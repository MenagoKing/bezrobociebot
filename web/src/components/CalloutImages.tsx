import { useEffect, useState, type DragEvent } from 'react';
import { CALLOUT_IMAGE_CHANCE, CALLOUT_IMAGE_MAX_BYTES, CALLOUT_IMAGE_TYPES, type CalloutImage } from '../../../shared/calloutImages.ts';
import { api } from '../api.ts';
import { toast } from '../store.ts';
import { ActionButton, ConfirmModal, Empty, InfoTip, Modal } from './ui.tsx';

const PCT = Math.round(CALLOUT_IMAGE_CHANCE * 100);
const MAX_MB = Math.round(CALLOUT_IMAGE_MAX_BYTES / 1024 / 1024);

const fileUrl = (name: string, section: number) => `/api/callout-images/${encodeURIComponent(name)}/file?s=${section}`;

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error ?? new Error('Nie udało się odczytać pliku'));
    r.readAsDataURL(file);
  });
}

/**
 * Zdjęcia do calloutów pump.fun (aktywnej sekcji): przycisk z liczbą zapisanych i okienko do dodawania (wybór plików /
 * przeciąganie). `section` = aktywna sekcja (zmiana przeładowuje listę), `onChanged` — po zmianie listy.
 */
export function CalloutImageBar({ section = 0, onChanged }: { section?: number; onChanged?: () => unknown }) {
  const [list, setList] = useState<CalloutImage[]>([]);
  const [open, setOpen] = useState(false);
  const load = async () => setList(await api.get<CalloutImage[]>('/api/callout-images'));
  const reload = async () => {
    await load();
    onChanged?.();
  };
  useEffect(() => {
    load().catch((e) => toast((e as Error).message, 'error'));
  }, [section]);
  return (
    <div className="co-tpl-bar">
      <button className="btn btn-sm" onClick={() => setOpen(true)}>
        Zdjęcia · {list.length}
      </button>
      <InfoTip>{list.length > 0 ? `Do ${PCT}% postów na pump.fun bot dołączy losowe zdjęcie z zapisanych.` : `Dodaj zdjęcia — bot dołączy losowe do ${PCT}% postów na pump.fun.`}</InfoTip>
      {open && <ImagesModal list={list} section={section} reload={reload} onClose={() => setOpen(false)} />}
    </div>
  );
}

function ImagesModal({ list, section, reload, onClose }: { list: CalloutImage[]; section: number; reload: () => Promise<void>; onClose: () => void }) {
  return (
    <Modal title="Zdjęcia do calloutów pump.fun" onClose={onClose} wide>
      <ImagesEditorBody list={list} section={section} reload={reload} />
    </Modal>
  );
}

/** Zdjęcia aktywnej sekcji bezpośrednio na stronie (zakładka Szablony i zdjęcia) — bez okienka. */
export function ImagesEditor({ section = 0, onChanged }: { section?: number; onChanged?: () => unknown }) {
  const [list, setList] = useState<CalloutImage[]>([]);
  const load = async () => setList(await api.get<CalloutImage[]>('/api/callout-images'));
  const reload = async () => {
    await load();
    onChanged?.();
  };
  useEffect(() => {
    load().catch((e) => toast((e as Error).message, 'error'));
  }, [section]);
  return <ImagesEditorBody list={list} section={section} reload={reload} />;
}

function ImagesEditorBody({ list, section, reload }: { list: CalloutImage[]; section: number; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);

  const upload = async (files: File[]) => {
    if (files.length === 0 || busy) return;
    let added = 0;
    const errors: string[] = [];
    try {
      for (const [i, file] of files.entries()) {
        setBusy(`Wysyłam ${i + 1} z ${files.length}…`);
        if (!CALLOUT_IMAGE_TYPES[file.type]) {
          errors.push(`${file.name}: to nie JPG, PNG, GIF ani WEBP`);
          continue;
        }
        if (file.size > CALLOUT_IMAGE_MAX_BYTES) {
          errors.push(`${file.name}: większe niż ${MAX_MB} MB`);
          continue;
        }
        try {
          await api.post('/api/callout-images', { filename: file.name, data: await readBase64(file) });
          added++;
        } catch (e) {
          errors.push(`${file.name}: ${(e as Error).message}`);
        }
      }
    } finally {
      setBusy(null);
      await reload().catch(() => undefined);
    }
    if (added) toast(`Dodano zdjęć: ${added}`, 'ok');
    if (errors.length) toast(`Pominięte (${errors.length}): ${errors.slice(0, 3).join('; ')}${errors.length > 3 ? '…' : ''}`, 'error');
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    void upload([...e.dataTransfer.files]);
  };

  const removeAll = async () => {
    try {
      for (const img of list) await api.del(`/api/callout-images/${encodeURIComponent(img.name)}`);
    } finally {
      await reload();
    }
  };

  return (
    <div className="co-img-editor">
        <div
          className={`co-img-drop${over ? ' over' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={onDrop}
        >
          <div>{busy ?? 'Przeciągnij tu zdjęcia (można wiele naraz)'}</div>
          <label className={`btn btn-sm${busy ? ' disabled' : ''}`}>
            Wybierz z plików
            <input
              type="file"
              accept={Object.keys(CALLOUT_IMAGE_TYPES).join(',')}
              multiple
              hidden
              disabled={!!busy}
              onChange={(e) => {
                const files = [...(e.target.files ?? [])];
                e.target.value = '';
                void upload(files);
              }}
            />
          </label>
          <div className="row" style={{ gap: 6 }}>
            <span className="muted">JPG, PNG, GIF, WEBP do {MAX_MB} MB</span>
            <InfoTip>Przy każdym poście na pump.fun bot z szansą {PCT}% klika ikonkę zdjęcia w okienku calloutu i dołącza losowe z tych poniżej.</InfoTip>
          </div>
        </div>

        <div className="co-tpl-head">
          <b>Zapisane · {list.length}</b>
          <button className="btn btn-sm" disabled={list.length === 0} onClick={() => setConfirmingClear(true)}>
            Usuń wszystkie
          </button>
        </div>
        {list.length === 0 ? (
          <Empty>Brak zdjęć.</Empty>
        ) : (
          <div className="co-img-grid">
            {list.map((img) => (
              <div key={img.name} className="co-img-item" title={img.original}>
                <img src={fileUrl(img.name, section)} alt={img.original} loading="lazy" />
                <ActionButton
                  className="btn-sm co-img-del"
                  onClick={async () => {
                    await api.del(`/api/callout-images/${encodeURIComponent(img.name)}`);
                    await reload();
                  }}
                >
                  Usuń
                </ActionButton>
              </div>
            ))}
          </div>
        )}
      {confirmingClear && (
        <ConfirmModal title="Usunąć wszystkie zdjęcia?" confirmLabel={`Usuń ${list.length}`} danger onConfirm={removeAll} onClose={() => setConfirmingClear(false)}>
          <p>Tej operacji nie da się cofnąć.</p>
        </ConfirmModal>
      )}
    </div>
  );
}
