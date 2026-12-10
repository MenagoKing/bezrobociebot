import { useEffect, useState, type ReactNode } from 'react';
import { SCENARIOS, SCENARIO_LABELS, type AppSettings, type Scenario, type SettingsSection } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { toast, useStore } from '../store.ts';
import { ActionButton, Panel, Toggle, InfoTip } from './ui.tsx';

export type Field =
  | { key: string; label: string; type: 'number'; unit?: string; step?: number; min?: number; max?: number; help?: string; def?: number }
  | { key: string; label: string; type: 'select'; options: [string, string][]; help?: string; def?: string | number }
  | { key: string; label: string; type: 'toggle'; help?: string; def?: boolean }
  | { key: string; label: string; type: 'text'; help?: string; def?: string }
  | { key: string; label: string; type: 'scenarios'; help?: string; def?: Scenario[] };

export interface FieldGroup {
  title: string;
  /** Zakładka, w której grupa się pojawia (w trybie `tabbed`); domyślnie = title. */
  tab?: string;
  desc?: string;
  fields: Field[];
}

function formatDefault(f: Field): string | null {
  if (f.def === undefined) return null;
  if (f.type === 'toggle') return f.def ? 'włączone' : 'wyłączone';
  if (f.type === 'number') return `${f.def.toLocaleString('pl-PL')}${f.unit ? ` ${f.unit}` : ''}`;
  if (f.type === 'select') return f.options.find(([v]) => v === String(f.def))?.[1] ?? String(f.def);
  if (f.type === 'scenarios') return f.def.length ? f.def.map((x) => SCENARIO_LABELS[x]).join(', ') : 'brak';
  return String(f.def);
}

type Draft = Record<string, unknown>;

export function ScenarioPicker({ value, onChange }: { value: Scenario[]; onChange: (v: Scenario[]) => void }) {
  return (
    <div className="chips">
      {SCENARIOS.map((s) => (
        <button
          type="button"
          key={s}
          className={`chip ${value.includes(s) ? 'on' : ''}`}
          onClick={() => onChange(value.includes(s) ? value.filter((x) => x !== s) : [...value, s])}
        >
          {SCENARIO_LABELS[s]}
        </button>
      ))}
    </div>
  );
}

export function FieldInput({ field, value, onChange }: { field: Field; value: unknown; onChange: (v: unknown) => void }) {
  switch (field.type) {
    case 'number':
      return (
        <div className={field.unit ? 'input-unit' : ''}>
          <input
            type="number"
            className="mono"
            step={field.step ?? 'any'}
            min={field.min}
            max={field.max}
            value={Number.isFinite(value as number) ? (value as number) : ''}
            onChange={(e) => onChange(e.target.value === '' ? NaN : Number(e.target.value))}
            style={{ width: '100%' }}
          />
          {field.unit && <span>{field.unit}</span>}
        </div>
      );
    case 'select':
      return (
        <select value={String(value)} onChange={(e) => onChange(typeof value === 'number' ? Number(e.target.value) : e.target.value)}>
          {field.options.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      );
    case 'toggle':
      return <Toggle checked={!!value} onChange={onChange} />;
    case 'text':
      return <input className="mono" value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />;
    case 'scenarios':
      return <ScenarioPicker value={(value as Scenario[]) ?? []} onChange={onChange} />;
  }
}

/** Formularz sekcji ustawień generowany z opisu pól; zapis walidowany po stronie serwera. */
export function SettingsForm<K extends SettingsSection>(props: {
  section: K;
  title: string;
  groups: FieldGroup[];
  aside?: (draft: AppSettings[K]) => ReactNode;
  actions?: ReactNode;
  /** Pokaż grupy jako zakładki (jedna widoczna naraz) zamiast wszystkich sekcji pod sobą. */
  tabbed?: boolean;
  /** Główny przełącznik nad zakładkami; gdy wyłączony, pola poniżej są wyszarzone. */
  master?: Extract<Field, { type: 'toggle' }>;
}) {
  const stored = useStore((s) => s.settings?.[props.section]);
  const [draft, setDraft] = useState<Draft>(() => ({ ...(stored as unknown as Draft) }));
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tabOf = (g: FieldGroup) => g.tab ?? g.title;
  const tabs = [...new Set(props.groups.map(tabOf))];
  const [activeTab, setActiveTab] = useState<string>(tabs[0] ?? '');
  const allFields = [...(props.master ? [props.master] : []), ...props.groups.flatMap((g) => g.fields)];
  // gdy każde pole zna swoją wartość domyślną, „Domyślne” przywraca tylko te pola (w szkicu), a nie całą sekcję na serwerze
  const localDefaults = allFields.every((f) => f.def !== undefined);
  const masterOff = props.master ? !draft[props.master.key] : false;

  useEffect(() => {
    if (!dirty && stored) setDraft({ ...(stored as unknown as Draft) });
  }, [stored, dirty]);

  /** Czy pole różni się od zapisanego na serwerze. */
  const changed = (key: string) => dirty && JSON.stringify(draft[key]) !== JSON.stringify((stored as unknown as Draft | undefined)?.[key]);

  const set = (key: string, v: unknown) => {
    setDraft((d) => ({ ...d, [key]: v }));
    setDirty(true);
  };

  const save = async () => {
    setError(null);
    try {
      await api.put(`/api/settings/${props.section}`, draft);
      setDirty(false);
      toast('Zapisano ustawienia', 'ok');
    } catch (err) {
      setError((err as Error).message);
      throw err;
    }
  };

  if (!stored) return null;
  return (
    <Panel
      title={props.title}
      actions={
        <>
          {props.actions}
          {dirty && (
            <button className="btn btn-ghost btn-sm" onClick={() => (setDraft({ ...(stored as unknown as Draft) }), setDirty(false), setError(null))}>
              Odrzuć zmiany
            </button>
          )}
          {localDefaults ? (
            <button
              className="btn btn-sm"
              title="Wstawia wartości domyślne tylko w tym panelu — zatwierdź przyciskiem Zapisz"
              onClick={() => {
                setDraft((d) => ({ ...d, ...Object.fromEntries(allFields.map((f) => [f.key, f.def])) }));
                setDirty(true);
              }}
            >
              Domyślne
            </button>
          ) : (
            <ActionButton className="btn-sm" onClick={() => api.post(`/api/settings/${props.section}/reset`).then(() => setDirty(false))} success="Przywrócono domyślne">
              Domyślne
            </ActionButton>
          )}
          <ActionButton className="btn-primary btn-sm" disabled={!dirty} onClick={save}>
            Zapisz
          </ActionButton>
        </>
      }
    >
      {error && <div className="err-box" style={{ marginBottom: 12 }}>{error}</div>}
      <div className={props.aside && !props.tabbed ? 'grid g-main' : ''}>
        <div>
          {props.master && (
            <label className={`form-master ${masterOff ? '' : 'on'}`}>
              <FieldInput field={props.master} value={draft[props.master.key]} onChange={(v) => set(props.master!.key, v)} />
              <span className="form-master-text">
                <span className="form-master-label">
                  {props.master.label}
                  {props.master.help && <InfoTip>{props.master.help}</InfoTip>}
                </span>
              </span>
            </label>
          )}
          {props.tabbed ? (
            <div className={`set-wrap ${masterOff ? 'form-disabled' : ''}`}>
              <div className="set-split">
                <nav className="set-nav" aria-label="Grupy ustawień">
                  {tabs.map((t) => {
                    const fields = props.groups.filter((g) => tabOf(g) === t).flatMap((g) => g.fields);
                    return (
                      <button type="button" key={t} className={`set-nav-item ${t === activeTab ? 'on' : ''}`} onClick={() => setActiveTab(t)} aria-current={t === activeTab ? 'true' : undefined}>
                        <span>{t}</span>
                        {fields.some((f) => changed(f.key)) ? <span className="set-nav-dot" title="Niezapisane zmiany" /> : <span className="set-nav-count">{fields.length}</span>}
                      </button>
                    );
                  })}
                </nav>
                <div className="set-pane">
                  {props.groups
                    .filter((g) => tabOf(g) === activeTab)
                    .map((g) => (
                      <section className="set-group" key={g.title}>
                        <header className="set-group-head">
                          <h3>
                            {g.title}
                            {g.desc && <InfoTip>{g.desc}</InfoTip>}
                          </h3>
                        </header>
                        <div className="set-rows">
                          {g.fields.map((f) => {
                            const def = formatDefault(f);
                            const wide = f.type === 'scenarios';
                            const Row = f.type === 'toggle' || wide ? 'div' : 'label';
                            return (
                              <Row className={`set-row ${wide ? 'wide' : ''} ${changed(f.key) ? 'changed' : ''}`} key={f.key}>
                                <span className="set-row-text">
                                  <span className="set-row-label">
                                    {f.label}
                                    {(f.help || def) && (
                                      <InfoTip>
                                        {f.help}
                                        {def && <div className="muted">Domyślnie: {def}</div>}
                                      </InfoTip>
                                    )}
                                  </span>
                                </span>
                                <span className={`set-row-ctl ${f.type === 'toggle' ? 'end' : ''}`}>
                                  <FieldInput field={f} value={draft[f.key]} onChange={(v) => set(f.key, v)} />
                                </span>
                              </Row>
                            );
                          })}
                        </div>
                      </section>
                    ))}
                  {props.aside && <div className="set-aside">{props.aside(draft as unknown as AppSettings[K])}</div>}
                </div>
              </div>
            </div>
          ) : (
            <div className={masterOff ? 'form-disabled' : ''}>
              {props.groups.map((g) => (
                <div className="form-section" key={g.title}>
                  <h4>
                    {g.title}
                    {g.desc && <InfoTip>{g.desc}</InfoTip>}
                  </h4>
                  <div className="form-grid">
                    {g.fields.map((f) => {
                      const def = formatDefault(f);
                      return (
                        <label className="field" key={f.key} style={f.type === 'scenarios' ? { gridColumn: '1 / -1' } : undefined}>
                          <span className="field-label">
                            {f.label}
                            {(f.help || def) && (
                              <InfoTip>
                                {f.help}
                                {def && <div className="muted">Domyślnie: {def}</div>}
                              </InfoTip>
                            )}
                          </span>
                          <FieldInput field={f} value={draft[f.key]} onChange={(v) => set(f.key, v)} />
                        </label>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        {props.aside && !props.tabbed && <div>{props.aside(draft as unknown as AppSettings[K])}</div>}
      </div>
    </Panel>
  );
}
