/**
 * P59.3: Zero-dependency Preact component & pure web-module behavioral test harness.
 *
 * Compiles `.ts` / `.tsx` files under `web/src/` on the fly via TypeScript's transpiler
 * and executes Preact functional components into inspectable VNode trees with stateful
 * `useState` / `useMemo` / `useRef` / `useCallback` / `useEffect` emulation — enabling
 * real behavioral contract tests instead of brittle `fs.readFileSync` source regexes.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const ROOT = process.cwd();

export interface VNodeLike {
  type: string | ((props: Record<string, any>) => any) | symbol;
  props: Record<string, any>;
}

const FRAGMENT_SYM = Symbol.for('kdk.test.fragment');

function normalizeChildren(raw: unknown): any[] {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return [];
  if (Array.isArray(raw)) {
    const out: any[] = [];
    for (const item of raw) out.push(...normalizeChildren(item));
    return out;
  }
  return [raw];
}

function createVNode(type: any, props: Record<string, any> | null, ...children: any[]): VNodeLike {
  const mergedProps: Record<string, any> = props ? { ...props } : {};
  if (children.length === 1) {
    mergedProps.children = children[0];
  } else if (children.length > 1) {
    mergedProps.children = children;
  }
  return { type, props: mergedProps };
}

function jsxRuntimeFn(type: any, props: Record<string, any> | null): VNodeLike {
  return { type, props: props ? { ...props } : {} };
}

interface HookInstance {
  states: any[];
  refs: Array<{ current: any }>;
  memos: Array<{ deps?: any[]; value: any }>;
  effects: Array<{ deps?: any[]; cleanup?: (() => void) | void }>;
  cursor: number;
  pendingEffects: Array<() => void>;
}

class HookDispatcher {
  private readonly instances = new Map<string, HookInstance>();
  private current: HookInstance | null = null;

  public beginComponent(key: string): HookInstance {
    let inst = this.instances.get(key);
    if (!inst) {
      inst = { states: [], refs: [], memos: [], effects: [], cursor: 0, pendingEffects: [] };
      this.instances.set(key, inst);
    }
    inst.cursor = 0;
    inst.pendingEffects = [];
    this.current = inst;
    return inst;
  }

  public endComponent(): void {
    this.current = null;
  }

  public flushEffects(): void {
    for (const inst of this.instances.values()) {
      const queue = inst.pendingEffects.splice(0);
      for (const fn of queue) {
        try { fn(); } catch { /* isolate effect errors in headless render */ }
      }
    }
  }

  public unmountAll(): void {
    for (const inst of this.instances.values()) {
      for (const eff of inst.effects) {
        try { if (typeof eff.cleanup === 'function') eff.cleanup(); } catch { /* ignore */ }
      }
    }
    this.instances.clear();
  }

  public useState = <T,>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
    const inst = this.current;
    if (!inst) {
      const val = typeof initial === 'function' ? (initial as () => T)() : initial;
      return [val, () => {}];
    }
    const idx = inst.cursor++;
    if (!(idx in inst.states)) {
      inst.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
    }
    const setter = (next: T | ((prev: T) => T)) => {
      inst.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(inst.states[idx]) : next;
    };
    return [inst.states[idx], setter];
  };

  public useRef = <T,>(initial: T): { current: T } => {
    const inst = this.current;
    if (!inst) return { current: initial };
    const idx = inst.cursor++;
    if (!(idx in inst.refs)) {
      inst.refs[idx] = { current: initial };
    }
    return inst.refs[idx]!;
  };

  public useMemo = <T,>(factory: () => T, deps?: any[]): T => {
    const inst = this.current;
    if (!inst) return factory();
    const idx = inst.cursor++;
    const prev = inst.memos[idx];
    if (prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, i) => Object.is(d, prev.deps![i]))) {
      return prev.value;
    }
    const value = factory();
    inst.memos[idx] = { deps, value };
    return value;
  };

  public useCallback = <T extends (...args: any[]) => any>(fn: T, deps?: any[]): T => {
    return this.useMemo(() => fn, deps);
  };

  public useEffect = (effect: () => void | (() => void), deps?: any[]): void => {
    const inst = this.current;
    if (!inst) return;
    const idx = inst.cursor++;
    const prev = inst.effects[idx];
    const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
    if (changed) {
      inst.pendingEffects.push(() => {
        if (typeof prev?.cleanup === 'function') prev.cleanup();
        const cleanup = effect();
        inst.effects[idx] = { deps, cleanup };
      });
    }
  };

  public useLayoutEffect = (effect: () => void | (() => void), deps?: any[]): void => {
    this.useEffect(effect, deps);
  };
}

export interface LoadWebModuleOptions {
  /** Custom module mocks keyed by suffix or specifier (e.g. 'lib/api', 'GlobalFeedbackHost'). */
  mocks?: Record<string, Record<string, any>>;
  /** Optional stubbed localStorage initial entries. */
  localStorage?: Record<string, string>;
}

function resolveTsFile(fromFile: string, specifier: string): string | null {
  const base = path.resolve(path.dirname(fromFile), specifier.replace(/\.js$/, ''));
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

export function createWebModuleLoader(options: LoadWebModuleOptions = {}) {
  const hooks = new HookDispatcher();
  const cache = new Map<string, Record<string, any>>();
  const storageMap = new Map<string, string>(Object.entries(options.localStorage ?? {}));

  const mockLocalStorage = {
    getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
    setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
    removeItem: (k: string) => { storageMap.delete(k); },
    clear: () => { storageMap.clear(); },
  };

  const noop = () => {};
  const unrefSetTimeout = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    const t = setTimeout(fn, ms, ...args);
    t.unref?.();
    return t;
  }) as typeof setTimeout;
  const unrefSetInterval = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    const t = setInterval(fn, ms, ...args);
    t.unref?.();
    return t;
  }) as typeof setInterval;
  const mockWindow = {
    setTimeout: unrefSetTimeout,
    clearTimeout,
    setInterval: unrefSetInterval,
    clearInterval,
    addEventListener: noop,
    removeEventListener: noop,
    innerWidth: 1280,
    innerHeight: 800,
    location: { hash: '', origin: 'http://127.0.0.1:8787', reload: noop },
    localStorage: mockLocalStorage,
  };
  const mockDocument = {
    addEventListener: noop,
    removeEventListener: noop,
    querySelector: () => null,
    activeElement: null,
    documentElement: { lang: 'zh', setAttribute: noop, getAttribute: () => null },
  };

  const builtIns: Record<string, Record<string, any>> = {
    preact: { h: createVNode, Fragment: FRAGMENT_SYM },
    'preact/jsx-runtime': { jsx: jsxRuntimeFn, jsxs: jsxRuntimeFn, Fragment: FRAGMENT_SYM },
    'preact/hooks': {
      useState: hooks.useState,
      useEffect: hooks.useEffect,
      useLayoutEffect: hooks.useLayoutEffect,
      useMemo: hooks.useMemo,
      useCallback: hooks.useCallback,
      useRef: hooks.useRef,
    },
    'preact/compat': {
      lazy: (loader: () => Promise<{ default: any }>) => loader,
      Suspense: ({ children }: { children?: any }) => createVNode(FRAGMENT_SYM, null, children),
      createPortal: (node: any) => node,
    },
  };

  function findMock(specifier: string, resolvedPath: string | null): Record<string, any> | undefined {
    if (!options.mocks) return undefined;
    if (options.mocks[specifier]) return options.mocks[specifier];
    const relResolved = resolvedPath ? path.relative(ROOT, resolvedPath).replace(/\\/g, '/') : '';
    for (const [key, value] of Object.entries(options.mocks)) {
      if (relResolved && (relResolved === key || relResolved.endsWith(`/${key}`) || relResolved.endsWith(key))) {
        return value;
      }
      if (specifier.endsWith(key)) return value;
    }
    return undefined;
  }

  function loadFile(absFile: string): Record<string, any> {
    const cached = cache.get(absFile);
    if (cached) return cached;

    const src = fs.readFileSync(absFile, 'utf8');
    const transpiled = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2023,
        jsx: ts.JsxEmit.ReactJSX,
        jsxImportSource: 'preact',
        esModuleInterop: true,
      },
      fileName: absFile,
    }).outputText;

    const mod = { exports: {} as Record<string, any> };
    cache.set(absFile, mod.exports);

    const localRequire = (specifier: string): any => {
      if (builtIns[specifier]) return builtIns[specifier];
      if (/\.(svg|png|jpg|webp|css)$/i.test(specifier)) return `/mock-asset/${path.basename(specifier)}`;
      const resolved = specifier.startsWith('.') ? resolveTsFile(absFile, specifier) : null;
      const mocked = findMock(specifier, resolved);
      if (mocked) return mocked;
      if (resolved) return loadFile(resolved);
      throw new Error(`web-test-harness: unmocked import '${specifier}' from ${path.relative(ROOT, absFile)}`);
    };

    const sandbox = vm.createContext({
      module: mod,
      exports: mod.exports,
      require: localRequire,
      console,
      setTimeout: unrefSetTimeout,
      clearTimeout,
      setInterval: unrefSetInterval,
      clearInterval,
      URL,
      URLSearchParams,
      Date,
      Math,
      JSON,
      Map,
      Set,
      Promise,
      Array,
      Object,
      RegExp,
      Error,
      Number,
      String,
      Boolean,
      encodeURIComponent,
      decodeURIComponent,
      parseInt,
      parseFloat,
      isNaN,
      isFinite,
      Symbol,
      Intl,
      TextEncoder,
      TextDecoder,
      AbortController,
      structuredClone,
      window: mockWindow,
      document: mockDocument,
      localStorage: mockLocalStorage,
      navigator: { clipboard: { writeText: async () => {} } },
    });
    new vm.Script(transpiled, { filename: absFile }).runInContext(sandbox);
    cache.set(absFile, mod.exports);
    return mod.exports;
  }

  function expandVNode(node: any, pathKey = 'root'): any {
    if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((child, i) => expandVNode(child, `${pathKey}[${i}]`));
    }
    if (typeof node === 'object' && 'type' in node) {
      const vn = node as VNodeLike;
      if (typeof vn.type === 'function') {
        const compKey = `${pathKey}:${vn.type.name || 'anon'}`;
        hooks.beginComponent(compKey);
        let rendered: any;
        try {
          rendered = vn.type(vn.props ?? {});
        } finally {
          hooks.endComponent();
        }
        return expandVNode(rendered, compKey);
      }
      const nextProps: Record<string, any> = { ...(vn.props ?? {}) };
      if ('children' in nextProps) {
        nextProps.children = normalizeChildren(nextProps.children).map((c, i) => expandVNode(c, `${pathKey}.${String(vn.type)}[${i}]`));
      }
      return { type: vn.type, props: nextProps };
    }
    return node;
  }

  function mount(Component: (props: any) => any, initialProps: Record<string, any>) {
    let currentProps: Record<string, any> = initialProps;
    let tree = expandVNode({ type: Component, props: currentProps }, 'root');
    hooks.flushEffects();
    tree = expandVNode({ type: Component, props: currentProps }, 'root');

    const rerender = (nextProps?: Record<string, any>) => {
      if (nextProps !== undefined) currentProps = nextProps;
      tree = expandVNode({ type: Component, props: currentProps }, 'root');
      hooks.flushEffects();
      tree = expandVNode({ type: Component, props: currentProps }, 'root');
      return tree;
    };

    return {
      get tree() {
        return tree;
      },
      rerender,
      queryAll: (predicate: string | ((n: VNodeLike) => boolean)) => queryAllNodes(tree, predicate),
      query: (predicate: string | ((n: VNodeLike) => boolean)) => queryAllNodes(tree, predicate)[0] ?? null,
      text: () => extractText(tree),
      click: (target: VNodeLike | string) => {
        const node = typeof target === 'string' ? queryAllNodes(tree, target)[0] : target;
        if (!node) throw new Error(`click: element not found (${String(target)})`);
        const handler = node.props?.onClick;
        if (typeof handler !== 'function') throw new Error(`click: element <${String(node.type)}> has no onClick handler`);
        handler({ preventDefault: noop, stopPropagation: noop, target: node, currentTarget: node });
        return rerender();
      },
      unmount: () => hooks.unmountAll(),
    };
  }

  return {
    load: (relPath: string) => loadFile(path.resolve(ROOT, relPath)),
    mount,
    storage: storageMap,
  };
}

function matchesSelector(node: VNodeLike, selector: string): boolean {
  let rest = selector.trim();
  if (!rest || typeof node.type !== 'string') return false;

  const tagMatch = /^([a-zA-Z][a-zA-Z0-9-]*)/.exec(rest);
  if (tagMatch) {
    if (node.type.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  while (rest.length > 0) {
    const classMatch = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
    if (classMatch) {
      const cls = String(node.props?.class ?? node.props?.className ?? '');
      if (!cls.split(/\s+/).includes(classMatch[1]!)) return false;
      rest = rest.slice(classMatch[0].length);
      continue;
    }
    const attrVal = /^\[([a-zA-Z0-9_-]+)="([^"]*)"\]/.exec(rest);
    if (attrVal) {
      const val = node.props?.[attrVal[1]!];
      if (String(val ?? '') !== attrVal[2]) return false;
      rest = rest.slice(attrVal[0].length);
      continue;
    }
    const attrOnly = /^\[([a-zA-Z0-9_-]+)\]/.exec(rest);
    if (attrOnly) {
      const val = node.props?.[attrOnly[1]!];
      if (val === undefined || val === false || val === null) return false;
      rest = rest.slice(attrOnly[0].length);
      continue;
    }
    return false;
  }
  return true;
}

export function queryAllNodes(root: any, predicate: string | ((n: VNodeLike) => boolean)): VNodeLike[] {
  const results: VNodeLike[] = [];
  const testFn = typeof predicate === 'string' ? (n: VNodeLike) => matchesSelector(n, predicate) : predicate;

  const visit = (node: any) => {
    if (node === null || node === undefined || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if ('type' in node) {
      const vn = node as VNodeLike;
      if (typeof vn.type === 'string' && testFn(vn)) {
        results.push(vn);
      }
      if (vn.props?.children !== undefined) {
        for (const child of normalizeChildren(vn.props.children)) visit(child);
      }
    }
  };
  visit(root);
  return results;
}

export function extractText(root: any): string {
  if (root === null || root === undefined || typeof root === 'boolean') return '';
  if (typeof root === 'string' || typeof root === 'number') return String(root);
  if (Array.isArray(root)) return root.map(extractText).join('');
  if (typeof root === 'object' && 'props' in root) {
    return normalizeChildren((root as VNodeLike).props?.children).map(extractText).join('');
  }
  return '';
}
