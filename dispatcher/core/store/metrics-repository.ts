import type { DatabaseSync } from 'node:sqlite';
import { validateMetricSample } from '../metrics.js';
import { redactSensitiveJson } from '../secret-hygiene.js';
import type { MetricSampleV1, MetricSubjectKind } from '../types.js';

export interface MetricSampleQuery {
  name?: string;
  subjectKind?: MetricSubjectKind;
  subjectId?: string;
  since?: string;
  until?: string;
  afterId?: number;
  limit?: number;
}

export interface StoredMetricSample {
  id: number;
  sample: MetricSampleV1;
}

export interface MetricSamplePruneReport {
  expiredDeleted: number;
  capDeleted: number;
  totalDeleted: number;
}

export interface MetricsRepositoryOptions {
  retentionDays: number;
  maxSamples: number;
  gaugeSampleIntervalMs: number;
}

export class MetricsRepository {
  private readonly db: DatabaseSync;
  private readonly metricSampleRetentionDays: number;
  private readonly metricSampleMaxSamples: number;
  private readonly metricGaugeSampleIntervalMs: number;

  constructor(db: DatabaseSync, options: MetricsRepositoryOptions) {
    this.db = db;
    this.metricSampleRetentionDays = options.retentionDays;
    this.metricSampleMaxSamples = options.maxSamples;
    this.metricGaugeSampleIntervalMs = options.gaugeSampleIntervalMs;
  }

  /** Batch append validated samples in one transaction. Gauges coalesce by series/time bucket; counters remain independent observations. */
  public appendMetricSamples(values: readonly unknown[]): Array<{ status: 'inserted' | 'coalesced' | 'rejected'; id?: number }> {
    const results: Array<{ status: 'inserted' | 'coalesced' | 'rejected'; id?: number }> = values.map(() => ({ status: 'rejected' }));
    const nowMs = Date.now();
    const retentionCutoffMs = nowMs - this.metricSampleRetentionDays * 24 * 60 * 60 * 1000;
    const accepted: Array<{ index: number; sample: MetricSampleV1; sampledAtMs: number; bucketMs: number | null; contextJson: string | null }> = [];
    values.forEach((value, index) => {
      const sample = validateMetricSample(value);
      if (!sample) return;
      const sampledAtMs = Date.parse(sample.sampledAt);
      if (sampledAtMs < retentionCutoffMs) return;
      const bucketMs = sample.kind === 'gauge'
        ? Math.floor(sampledAtMs / this.metricGaugeSampleIntervalMs) * this.metricGaugeSampleIntervalMs
        : null;
      accepted.push({ index, sample, sampledAtMs, bucketMs, contextJson: sample.context ? JSON.stringify(sample.context) : null });
    });
    if (accepted.length === 0) return results;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of accepted) {
        const { index, sample, sampledAtMs, bucketMs, contextJson } = item;
        let id: number;
        let status: 'inserted' | 'coalesced' = 'inserted';
        if (sample.kind === 'gauge') {
          const existing = this.db.prepare(
            `SELECT id, sampled_at_ms FROM metric_samples
             WHERE name = ? AND subject_kind = ? AND subject_id = ? AND sample_bucket_ms = ? AND kind = 'gauge'`,
          ).get(sample.name, sample.subject.kind, sample.subject.id, bucketMs) as { id: number; sampled_at_ms: number } | undefined;
          if (existing) {
            id = Number(existing.id);
            status = 'coalesced';
            // Out-of-order observations never overwrite a newer sample in the same bucket.
            if (sampledAtMs >= Number(existing.sampled_at_ms)) {
              this.db.prepare(`UPDATE metric_samples SET schema_version = ?, value = ?, unit = ?, sampled_at = ?, sampled_at_ms = ?,
                source = ?, confidence = ?, attribution = ?, freshness_ttl_ms = ?, context_json = ? WHERE id = ?`).run(
                sample.schemaVersion, sample.value, sample.unit, sample.sampledAt, sampledAtMs,
                sample.source, sample.confidence, sample.attribution, sample.freshnessTtlMs ?? null, contextJson, id,
              );
            }
          } else {
            const result = this.db.prepare(`INSERT INTO metric_samples (
              schema_version, name, kind, value, unit, subject_kind, subject_id, sampled_at, sampled_at_ms,
              sample_bucket_ms, source, confidence, attribution, freshness_ttl_ms, context_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
              sample.schemaVersion, sample.name, sample.kind, sample.value, sample.unit,
              sample.subject.kind, sample.subject.id, sample.sampledAt, sampledAtMs, bucketMs,
              sample.source, sample.confidence, sample.attribution, sample.freshnessTtlMs ?? null, contextJson,
            );
            id = Number(result.lastInsertRowid);
          }
        } else {
          const result = this.db.prepare(`INSERT INTO metric_samples (
            schema_version, name, kind, value, unit, subject_kind, subject_id, sampled_at, sampled_at_ms,
            sample_bucket_ms, source, confidence, attribution, freshness_ttl_ms, context_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`).run(
            sample.schemaVersion, sample.name, sample.kind, sample.value, sample.unit,
            sample.subject.kind, sample.subject.id, sample.sampledAt, sampledAtMs,
            sample.source, sample.confidence, sample.attribution, sample.freshnessTtlMs ?? null, contextJson,
          );
          id = Number(result.lastInsertRowid);
        }
        results[index] = { status, id };
      }
      this.pruneMetricSamplesInTransaction(nowMs);
      this.db.exec('COMMIT');
      return results;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw error;
    }
  }

  public appendMetricSample(value: unknown): { status: 'inserted' | 'coalesced' | 'rejected'; id?: number } {
    return this.appendMetricSamples([value])[0] ?? { status: 'rejected' };
  }

  /** Delete expired samples and enforce the global hard cap, retaining newest observations. */
  private pruneMetricSamplesInTransaction(nowMs: number): MetricSamplePruneReport {
    const cutoffMs = nowMs - this.metricSampleRetentionDays * 24 * 60 * 60 * 1000;
    const expiredDeleted = Number(this.db.prepare('DELETE FROM metric_samples WHERE sampled_at_ms < ?').run(cutoffMs).changes);
    const countRow = this.db.prepare('SELECT sample_count FROM metric_sample_state WHERE id = 1').get() as { sample_count: number } | undefined;
    const overflow = Math.max(0, Number(countRow?.sample_count ?? 0) - this.metricSampleMaxSamples);
    const capDeleted = overflow > 0
      ? Number(this.db.prepare(`DELETE FROM metric_samples WHERE id IN (
          SELECT id FROM metric_samples ORDER BY sampled_at_ms ASC, id ASC LIMIT ?
        )`).run(overflow).changes)
      : 0;
    return { expiredDeleted, capDeleted, totalDeleted: expiredDeleted + capDeleted };
  }

  public pruneMetricSamples(nowMs = Date.now()): MetricSamplePruneReport {
    if (!Number.isFinite(nowMs)) throw new RangeError('nowMs must be finite');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const report = this.pruneMetricSamplesInTransaction(nowMs);
      this.db.exec('COMMIT');
      return report;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw error;
    }
  }

  /** Bounded, ID-cursor query. Filters use validated, parameterized columns only. */
  public listMetricSamples(query: MetricSampleQuery = {}): StoredMetricSample[] {
    const limit = Math.max(1, Math.min(501, Math.floor(Number.isFinite(query.limit) ? query.limit ?? 100 : 100)));
    const afterId = Math.max(0, Math.floor(Number.isSafeInteger(query.afterId) && (query.afterId ?? 0) >= 0 ? query.afterId ?? 0 : 0));
    const clauses = ['id > ?'];
    const params: Array<string | number> = [afterId];
    if (query.name !== undefined) {
      clauses.push('name = ?'); params.push(query.name);
    }
    if (query.subjectKind !== undefined) {
      clauses.push('subject_kind = ?'); params.push(query.subjectKind);
    }
    if (query.subjectId !== undefined) {
      clauses.push('subject_id = ?'); params.push(query.subjectId);
    }
    if (query.since !== undefined) {
      const sinceMs = Date.parse(query.since);
      if (!Number.isFinite(sinceMs)) throw new RangeError('Invalid metric sample since timestamp');
      clauses.push('sampled_at_ms >= ?'); params.push(sinceMs);
    }
    if (query.until !== undefined) {
      const untilMs = Date.parse(query.until);
      if (!Number.isFinite(untilMs)) throw new RangeError('Invalid metric sample until timestamp');
      clauses.push('sampled_at_ms <= ?'); params.push(untilMs);
    }
    params.push(limit);
    const rows = this.db.prepare(`SELECT id, schema_version, name, kind, value, unit, subject_kind, subject_id,
      sampled_at, source, confidence, attribution, freshness_ttl_ms, context_json
      FROM metric_samples WHERE ${clauses.join(' AND ')} ORDER BY id ASC LIMIT ?`).all(...params) as unknown as Array<{
        id: number; schema_version: number; name: string; kind: string; value: number; unit: string;
        subject_kind: string; subject_id: string; sampled_at: string; source: string; confidence: string;
        attribution: string; freshness_ttl_ms: number | null; context_json: string | null;
      }>;
    return rows.map((row) => ({
      id: Number(row.id),
      sample: {
        schemaVersion: 1,
        name: row.name,
        kind: row.kind as MetricSampleV1['kind'],
        value: Number(row.value),
        unit: row.unit as MetricSampleV1['unit'],
        subject: { kind: row.subject_kind as MetricSampleV1['subject']['kind'], id: row.subject_id },
        sampledAt: row.sampled_at,
        source: row.source as MetricSampleV1['source'],
        confidence: row.confidence as MetricSampleV1['confidence'],
        attribution: row.attribution as MetricSampleV1['attribution'],
        ...(row.freshness_ttl_ms !== null ? { freshnessTtlMs: Number(row.freshness_ttl_ms) } : {}),
        ...(row.context_json ? { context: JSON.parse(redactSensitiveJson(row.context_json)) as MetricSampleV1['context'] } : {}),
      },
    }));
  }

  /** Return the newest bounded metric observations for dashboard snapshot views. */
  public listLatestMetricSamples(query: MetricSampleQuery = {}): StoredMetricSample[] {
    const limit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(query.limit) ? query.limit ?? 500 : 500)));
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (query.name !== undefined) { clauses.push('name = ?'); params.push(query.name); }
    if (query.subjectKind !== undefined) { clauses.push('subject_kind = ?'); params.push(query.subjectKind); }
    if (query.subjectId !== undefined) { clauses.push('subject_id = ?'); params.push(query.subjectId); }
    if (query.since !== undefined) {
      const sinceMs = Date.parse(query.since);
      if (!Number.isFinite(sinceMs)) throw new RangeError('Invalid metric sample since timestamp');
      clauses.push('sampled_at_ms >= ?'); params.push(sinceMs);
    }
    if (query.until !== undefined) {
      const untilMs = Date.parse(query.until);
      if (!Number.isFinite(untilMs)) throw new RangeError('Invalid metric sample until timestamp');
      clauses.push('sampled_at_ms <= ?'); params.push(untilMs);
    }
    params.push(limit);
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT id, schema_version, name, kind, value, unit, subject_kind, subject_id,
      sampled_at, source, confidence, attribution, freshness_ttl_ms, context_json
      FROM metric_samples ${where} ORDER BY sampled_at_ms DESC, id DESC LIMIT ?`).all(...params) as unknown as Array<{
        id: number; schema_version: number; name: string; kind: string; value: number; unit: string;
        subject_kind: string; subject_id: string; sampled_at: string; source: string; confidence: string;
        attribution: string; freshness_ttl_ms: number | null; context_json: string | null;
      }>;
    return rows.map((row) => ({
      id: Number(row.id),
      sample: {
        schemaVersion: 1,
        name: row.name,
        kind: row.kind as MetricSampleV1['kind'],
        value: Number(row.value),
        unit: row.unit as MetricSampleV1['unit'],
        subject: { kind: row.subject_kind as MetricSampleV1['subject']['kind'], id: row.subject_id },
        sampledAt: row.sampled_at,
        source: row.source as MetricSampleV1['source'],
        confidence: row.confidence as MetricSampleV1['confidence'],
        attribution: row.attribution as MetricSampleV1['attribution'],
        ...(row.freshness_ttl_ms !== null ? { freshnessTtlMs: Number(row.freshness_ttl_ms) } : {}),
        ...(row.context_json ? { context: JSON.parse(redactSensitiveJson(row.context_json)) as MetricSampleV1['context'] } : {}),
      },
    }));
  }
}
