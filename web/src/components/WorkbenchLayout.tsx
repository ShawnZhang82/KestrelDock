import type { ComponentChildren } from 'preact';

export interface WorkbenchTabItem<T extends string = string> {
  id: T;
  label: string;
  count?: number | string;
}

export function WorkbenchHeader({ title, subtitle, actions }: {
  title: string;
  subtitle?: string;
  actions?: ComponentChildren;
}) {
  return (
    <header class="wb-head">
      <div class="wb-head-text">
        <h2 class="wb-title">{title}</h2>
        {subtitle && <p class="wb-subtitle">{subtitle}</p>}
      </div>
      {actions && <div class="wb-head-actions">{actions}</div>}
    </header>
  );
}

export function WorkbenchTabs<T extends string>({ tabs, active, onChange, small = false, label }: {
  tabs: ReadonlyArray<WorkbenchTabItem<T>>;
  active: T;
  onChange: (id: T) => void;
  small?: boolean;
  label?: string;
}) {
  return (
    <div class={small ? 'wb-tabs wb-tabs-sm' : 'wb-tabs'} role="tablist" aria-label={label || 'Section tabs'}>
      {tabs.map((t) => {
        const isActive = t.id === active;
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            class={`wb-tab${isActive ? ' active' : ''}`}
            onClick={() => onChange(t.id)}
          >
            <span class="wb-tab-label">{t.label}</span>
            {t.count !== undefined && <span class="wb-tab-count">{t.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function WorkbenchScaffold({
  header,
  tabs,
  className = '',
  frameAttrs,
  children,
}: {
  header: ComponentChildren;
  tabs: ComponentChildren;
  className?: string;
  frameAttrs?: Record<string, string>;
  children: ComponentChildren;
}) {
  return (
    <div class={`workbench-frame wb-scaffold${className ? ` ${className}` : ''}`} data-workbench-scaffold {...frameAttrs}>
      {header}
      {tabs}
      <div class="wb-scaffold-body" data-workbench-scaffold-body>
        {children}
      </div>
    </div>
  );
}

export function WorkbenchSection({ title, subtitle, actions, children, className = '' }: {
  title?: string;
  subtitle?: string;
  actions?: ComponentChildren;
  children: ComponentChildren;
  className?: string;
}) {
  return (
    <section class={`wb-section${className ? ' ' + className : ''}`}>
      {(title || actions || subtitle) && (
        <div class="wb-section-head">
          <div class="wb-section-titles">
            {title && <strong class="wb-section-title">{title}</strong>}
            {subtitle && <div class="wb-section-subtitle">{subtitle}</div>}
          </div>
          {actions && <div class="wb-section-actions">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}
