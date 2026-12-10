import { useEffect, useState } from 'react';
import { CALLOUT_SECTION_MAX_COUNT } from '../../../shared/calloutTemplates.ts';
import type { CalloutSections } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { toast } from '../store.ts';
import { ActionButton, ConfirmModal, InfoTip, Modal } from './ui.tsx';

/** Sekcje calloutów (każda: własne szablony i zdjęcia). Aktywna jest zapisana na serwerze — z niej losuje też bot. */
export function useCalloutSections() {
  const [state, setState] = useState<CalloutSections>({ sections: [], active: 0 });
  const reload = async () => setState(await api.get<CalloutSections>('/api/callout-sections'));
  useEffect(() => {
    reload().catch((e) => toast((e as Error).message, 'error'));
  }, []);
  const set = async (p: Promise<CalloutSections>) => setState(await p);
  return {
    ...state,
    reload,
    select: (id: number) => set(api.put<CalloutSections>('/api/callout-sections/active', { id })),
    create: () => set(api.post<CalloutSections>('/api/callout-sections', {})),
    rename: (id: number, name: string) => set(api.put<CalloutSections>(`/api/callout-sections/${id}`, { name })),
    remove: (id: number) => set(api.del<CalloutSections>(`/api/callout-sections/${id}`)),
  };
}

export type CalloutSectionsState = ReturnType<typeof useCalloutSections>;

/** Szablony calloutów (sekcje) jako duże karty; kliknięcie wybiera szablon (z niego losuje też bot) i otwiera jego callouty. */
export function CalloutSectionCards({ sections, onOpen }: { sections: CalloutSectionsState; onOpen: () => void }) {
  return (
    <div className="co-sec-cards">
      {sections.sections.map((x) => (
        <button
          key={x.id}
          type="button"
          className={`co-sec-card${x.id === sections.active ? ' active' : ''}`}
          onClick={() => {
            const go = x.id === sections.active ? Promise.resolve() : sections.select(x.id);
            go.then(onOpen, (e) => toast((e as Error).message, 'error'));
          }}
        >
          <b>{x.name}</b>
          <span className="co-sec-card-meta">
            {x.templates} {x.templates === 1 ? 'callout' : 'calloutów'} · {x.images} {x.images === 1 ? 'zdjęcie' : 'zdjęć'}
          </span>
          {x.id === sections.active && <span className="pz-badge">używa bot</span>}
          <span className="co-sec-card-go">Otwórz →</span>
        </button>
      ))}
      {sections.sections.length < CALLOUT_SECTION_MAX_COUNT && (
        <button type="button" className="co-sec-card new" onClick={() => sections.create().catch((e) => toast((e as Error).message, 'error'))}>
          + Nowy szablon
        </button>
      )}
    </div>
  );
}

/** Nagłówek otwartego szablonu: powrót do kart, nazwa, zmiana nazwy i usunięcie. */
export function CalloutSectionHeader({ sections, onBack }: { sections: CalloutSectionsState; onBack: () => void }) {
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const active = sections.sections.find((x) => x.id === sections.active);
  if (!active) return null;
  return (
    <div className="co-sec-head">
      <button className="btn btn-sm" onClick={onBack}>
        ← Szablony
      </button>
      <h2>{active.name}</h2>
      <span className="pz-badge">używa bot</span>
      <InfoTip>Z tego szablonu losują callouty panel i bot (auto-callouty). Inny szablon wybierzesz na liście kart.</InfoTip>
      <span className="grow" />
      <button className="btn btn-sm" onClick={() => setRenaming(true)}>
        Zmień nazwę
      </button>
      <button className="btn btn-sm" disabled={sections.sections.length <= 1} onClick={() => setDeleting(true)}>
        Usuń szablon
      </button>
      {renaming && <RenameModal name={active.name} onSave={(name) => sections.rename(active.id, name)} onClose={() => setRenaming(false)} />}
      {deleting && (
        <ConfirmModal
          title={`Usunąć szablon „${active.name}”?`}
          confirmLabel="Usuń szablon"
          danger
          onConfirm={async () => {
            await sections.remove(active.id);
            onBack();
          }}
          onClose={() => setDeleting(false)}
        >
          <p>
            Razem z nim znikną jego callouty ({active.templates}) i zdjęcia ({active.images}). Tej operacji nie da się cofnąć.
          </p>
        </ConfirmModal>
      )}
    </div>
  );
}

export function CalloutSectionBar({ sections }: { sections: CalloutSectionsState }) {
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const active = sections.sections.find((x) => x.id === sections.active);
  if (!active) return null;
  return (
    <div className="co-tpl-bar co-sec-bar">
      <span className="small muted">Sekcja:</span>
      <div className="seg seg-sm" role="tablist">
        {sections.sections.map((x) => (
          <button
            key={x.id}
            role="tab"
            aria-selected={x.id === sections.active}
            className={x.id === sections.active ? 'on' : ''}
            title={`Szablonów: ${x.templates} · zdjęć: ${x.images}`}
            onClick={() => x.id !== sections.active && sections.select(x.id).catch((e) => toast((e as Error).message, 'error'))}
          >
            {x.name} · {x.templates}/{x.images}
          </button>
        ))}
      </div>
      <ActionButton className="btn-sm" disabled={sections.sections.length >= CALLOUT_SECTION_MAX_COUNT} title="Nowa, pusta sekcja — bez szablonów i zdjęć" onClick={sections.create}>
        + Nowa sekcja
      </ActionButton>
      <button className="btn btn-sm" onClick={() => setRenaming(true)}>
        Zmień nazwę
      </button>
      <button className="btn btn-sm" disabled={sections.sections.length <= 1} onClick={() => setDeleting(true)}>
        Usuń sekcję
      </button>
      <InfoTip>Szablony i zdjęcia poniżej należą do sekcji „{active.name}” — z niej losuje panel i bot (auto-callouty).</InfoTip>
      {renaming && <RenameModal name={active.name} onSave={(name) => sections.rename(active.id, name)} onClose={() => setRenaming(false)} />}
      {deleting && (
        <ConfirmModal title={`Usunąć sekcję „${active.name}”?`} confirmLabel="Usuń sekcję" danger onConfirm={() => sections.remove(active.id)} onClose={() => setDeleting(false)}>
          <p>
            Razem z nią znikną jej szablony ({active.templates}) i zdjęcia ({active.images}). Tej operacji nie da się cofnąć.
          </p>
        </ConfirmModal>
      )}
    </div>
  );
}

function RenameModal({ name, onSave, onClose }: { name: string; onSave: (name: string) => Promise<unknown>; onClose: () => void }) {
  const [value, setValue] = useState(name);
  return (
    <Modal
      title="Nazwa sekcji"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Anuluj
          </button>
          <ActionButton
            className="btn-primary"
            disabled={!value.trim()}
            onClick={async () => {
              await onSave(value.trim());
              onClose();
            }}
          >
            Zapisz
          </ActionButton>
        </>
      }
    >
      <input value={value} maxLength={40} autoFocus onChange={(e) => setValue(e.target.value)} aria-label="Nazwa sekcji" style={{ width: '100%' }} />
    </Modal>
  );
}
