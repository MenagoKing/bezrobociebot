import { useEffect, useRef, useState } from 'react';
import { CALLOUT_TEMPLATE_MAX_COUNT, CALLOUT_TEMPLATE_MAX_LENGTH, fillTemplate, pickRandom, splitTemplates, type TemplateSplitMode } from '../../../shared/calloutTemplates.ts';
import type { CalloutTemplate, TokenInfo } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { toast } from '../store.ts';
import { ActionButton, ConfirmModal, Empty, Modal, Toggle } from './ui.tsx';

const RANDOM_KEY = 'soldesk.callout.random';

/**
 * Szablony calloutów i losowanie: lista z serwera (aktywnej sekcji), przełącznik „losuj przed postem” i wybór tekstu
 * dla wklejonego tokena. `section` = aktywna sekcja (zmiana przeładowuje listę), `onChanged` — po zmianie listy.
 */
export function useCalloutTemplates(sessionToken: TokenInfo | null, section = 0, onChanged?: () => unknown) {
  const [list, setList] = useState<CalloutTemplate[]>([]);
  const [random, setRandom] = useState(() => localStorage.getItem(RANDOM_KEY) === '1');
  useEffect(() => localStorage.setItem(RANDOM_KEY, random ? '1' : '0'), [random]);
  const last = useRef<string | null>(null);

  const load = async () => setList(await api.get<CalloutTemplate[]>('/api/callout-templates'));
  const reload = async () => {
    await load();
    onChanged?.();
  };
  useEffect(() => {
    last.current = null;
    load().catch((e) => toast((e as Error).message, 'error'));
  }, [section]);

  /** Teksty gotowe do publikacji. {ticker} znamy tylko dla tokena bieżącej sesji — dla innego adresu zostaje niewypełniony. */
  const usable = (tokenInput: string): string[] => {
    const sameToken = !!sessionToken && tokenInput.toLowerCase().includes(sessionToken.address.toLowerCase());
    const symbol = sameToken ? sessionToken.symbol : null;
    return list.map((t) => fillTemplate(t.body, symbol)).filter((t): t is string => !!t);
  };

  /** Pojedynczy szablon do pola tekstu: z {ticker} sesji, a gdy czegoś nie da się uzupełnić — bez zmian, do ręcznej poprawki. */
  const fill = (body: string): string => fillTemplate(body, sessionToken?.symbol ?? null) ?? body;

  const draw = (tokenInput: string): string | null => {
    const text = pickRandom(usable(tokenInput), last.current);
    if (text !== null) last.current = text;
    return text;
  };

  return { list, reload, random, setRandom, usable, fill, draw };
}

export type CalloutTemplatesState = ReturnType<typeof useCalloutTemplates>;

/** Wylosowany tekst w oknie potwierdzenia — użytkownik widzi dokładnie to, co zostanie opublikowane. */
export function DrawnText({ templates, tokenInput, text, onRedraw }: { templates: CalloutTemplatesState; tokenInput: string; text: string; onRedraw: (text: string) => void }) {
  return (
    <div className="co-tpl-drawn">
      <div className="co-tpl-body">{text}</div>
      <button
        className="btn btn-sm"
        disabled={templates.usable(tokenInput).length < 2}
        onClick={() => {
          const next = templates.draw(tokenInput);
          if (next !== null) onRedraw(next);
        }}
      >
        Losuj ponownie
      </button>
    </div>
  );
}

export function TemplateBar({ templates, tokenInput, draft, onUse }: { templates: CalloutTemplatesState; tokenInput: string; draft: string; onUse: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const count = templates.list.length;
  const ready = templates.usable(tokenInput).length;
  return (
    <div className="co-tpl-bar">
      <button className="btn btn-sm" onClick={() => setOpen(true)}>
        Szablony · {count}
      </button>
      <button
        className="btn btn-sm"
        disabled={ready === 0}
        title={ready === 0 ? 'Brak szablonu, który da się teraz wstawić' : 'Wstaw losowy szablon do pola tekstu'}
        onClick={() => {
          const text = templates.draw(tokenInput);
          if (text !== null) onUse(text);
        }}
      >
        Losuj
      </button>
      <ActionButton
        className="btn-sm"
        disabled={!draft.trim()}
        success="Zapisano szablon"
        onClick={async () => {
          await api.post('/api/callout-templates', { body: draft });
          await templates.reload();
        }}
      >
        Zapisz tekst jako szablon
      </ActionButton>
      <span className="co-tpl-toggle">
        <Toggle checked={templates.random} onChange={templates.setRandom} label="Losuj szablon przed każdym postem" />
      </span>
      {open && <TemplatesModal templates={templates} onUse={onUse} onClose={() => setOpen(false)} />}
    </div>
  );
}

function TemplatesModal({ templates, onUse, onClose }: { templates: CalloutTemplatesState; onUse: (text: string) => void; onClose: () => void }) {
  return (
    <Modal title="Szablony calloutów" onClose={onClose} wide>
      <TemplatesEditor
        templates={templates}
        onUse={(text) => {
          onUse(text);
          onClose();
        }}
      />
    </Modal>
  );
}

/**
 * Szablony aktywnej sekcji: dodawanie (wklejona lista albo plik .txt) i lista zapisanych. `onUse` — przycisk „Wstaw”
 * przy szablonie (wstawia tekst do calloutu); bez niego lista tylko do przeglądania i usuwania.
 */
export function TemplatesEditor({ templates, onUse }: { templates: CalloutTemplatesState; onUse?: (text: string) => void }) {
  const [input, setInput] = useState('');
  const [mode, setMode] = useState<TemplateSplitMode>('lines');
  const [confirmingClear, setConfirmingClear] = useState(false);
  const parts = splitTemplates(input, mode);
  const saved = new Set(templates.list.map((t) => t.body));
  const fresh = [...new Set(parts)].filter((p) => !saved.has(p));
  const tooLong = parts.filter((p) => p.length > CALLOUT_TEMPLATE_MAX_LENGTH).length;
  const overLimit = templates.list.length + fresh.length > CALLOUT_TEMPLATE_MAX_COUNT;

  const addAll = async () => {
    const r = await api.post<{ added: number; skipped: number }>('/api/callout-templates/bulk', { bodies: parts });
    await templates.reload();
    setInput('');
    toast(`Dodano szablonów: ${r.added}${r.skipped ? ` · pominięte powtórki: ${r.skipped}` : ''}`, 'ok');
  };

  const removeAll = async () => {
    try {
      for (const t of templates.list) await api.del(`/api/callout-templates/${t.id}`);
    } finally {
      await templates.reload();
    }
  };

  return (
    <div className="co-tpl-editor">
        <div className="co-tpl-add">
          <div className="seg seg-sm">
            <button className={mode === 'lines' ? 'on' : ''} onClick={() => setMode('lines')}>
              Każda linia = szablon
            </button>
            <button className={mode === 'blocks' ? 'on' : ''} onClick={() => setMode('blocks')}>
              Bloki oddzielone pustą linią
            </button>
          </div>
          <textarea
            rows={7}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={mode === 'lines' ? 'Wklej wiele szablonów — po jednym w linii' : 'Wklej wiele szablonów — oddziel je pustą linią albo „---”'}
            aria-label="Szablony do dodania"
          />
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <ActionButton className="btn-primary" onClick={addAll} disabled={fresh.length === 0 || tooLong > 0 || overLimit}>
              Dodaj {fresh.length}
            </ActionButton>
            <label className="btn">
              Wczytaj z pliku .txt
              <input
                type="file"
                accept=".txt,text/plain"
                hidden
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (!file) return;
                  if (file.size > 1_000_000) return toast('Plik jest za duży (maks. 1 MB)', 'error');
                  file.text().then(setInput, (err) => toast((err as Error).message, 'error'));
                }}
              />
            </label>
            {parts.length > 0 && (
              <span className="small muted">
                Rozpoznano: {parts.length} · nowych: {fresh.length}
              </span>
            )}
          </div>
          {tooLong > 0 && <div className="err-box small">Za długich szablonów (ponad {CALLOUT_TEMPLATE_MAX_LENGTH} znaków): {tooLong}</div>}
          {overLimit && <div className="err-box small">Limit to {CALLOUT_TEMPLATE_MAX_COUNT} szablonów — zapisanych jest już {templates.list.length}.</div>}
        </div>

        <div className="co-tpl-head">
          <b>
            Zapisane · {templates.list.length}
          </b>
          <button className="btn btn-sm" disabled={templates.list.length === 0} onClick={() => setConfirmingClear(true)}>
            Usuń wszystkie
          </button>
        </div>
        {templates.list.length === 0 ? (
          <Empty>Brak szablonów.</Empty>
        ) : (
          <div className="co-tpl-list">
            {templates.list.map((t) => (
              <div key={t.id} className="co-tpl-item">
                <div className="co-tpl-body">{t.body}</div>
                {onUse && (
                  <button className="btn btn-sm" onClick={() => onUse(templates.fill(t.body))}>
                    Wstaw
                  </button>
                )}
                <ActionButton
                  className="btn-sm"
                  onClick={async () => {
                    await api.del(`/api/callout-templates/${t.id}`);
                    await templates.reload();
                  }}
                >
                  Usuń
                </ActionButton>
              </div>
            ))}
          </div>
        )}
      {confirmingClear && (
        <ConfirmModal title="Usunąć wszystkie szablony?" confirmLabel={`Usuń ${templates.list.length}`} danger onConfirm={removeAll} onClose={() => setConfirmingClear(false)}>
          <p>Tej operacji nie da się cofnąć.</p>
        </ConfirmModal>
      )}
    </div>
  );
}
