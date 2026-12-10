import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CALLOUT_IMAGE_MAX_BYTES, CALLOUT_IMAGE_MAX_COUNT, type CalloutImage } from '../../../shared/calloutImages.ts';
import { UserError } from '../core/util.ts';

/** Rozpoznaje format po pierwszych bajtach pliku (nie ufamy nazwie ani typowi z przeglądarki). */
export function sniffImage(buf: Buffer): 'jpg' | 'png' | 'gif' | 'webp' | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return 'gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

const NAME_RE = /^(\d{13})-([0-9a-f]{6})-([A-Za-z0-9._-]{0,80})\.(jpg|png|gif|webp)$/;
const MIME: Record<string, string> = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };

/**
 * Zdjęcia do calloutów pump.fun — zwykłe pliki w katalogu danych (data/callout-images). Bot losuje z nich zdjęcie
 * do posta (CALLOUT_IMAGE_CHANCE); panel je dodaje, pokazuje i usuwa. Każda sekcja calloutów ma własny katalog:
 * sekcja 1 — sam callout-images (zdjęcia sprzed sekcji zostają na miejscu), kolejne — callout-images/s<id>.
 */
export class CalloutImageStore {
  readonly dir: string;
  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'callout-images');
  }

  /** katalog zdjęć sekcji */
  sectionDir(section: number): string {
    return section === 1 ? this.dir : path.join(this.dir, `s${Math.trunc(section)}`);
  }

  list(section = 1): CalloutImage[] {
    const dir = this.sectionDir(section);
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const out: CalloutImage[] = [];
    for (const name of names) {
      const m = NAME_RE.exec(name);
      if (!m) continue;
      try {
        const st = fs.statSync(path.join(dir, name));
        out.push({ name, original: `${m[3] || 'zdjecie'}.${m[4]}`, bytes: st.size, addedAt: new Date(Number(m[1])).toISOString() });
      } catch {}
    }
    return out.sort((a, b) => b.name.localeCompare(a.name));
  }

  add(original: string, data: Buffer, section = 1): CalloutImage {
    if (data.length === 0) throw new UserError('Plik jest pusty.');
    if (data.length > CALLOUT_IMAGE_MAX_BYTES) throw new UserError(`Zdjęcie jest za duże (maks. ${Math.round(CALLOUT_IMAGE_MAX_BYTES / 1024 / 1024)} MB).`);
    const ext = sniffImage(data);
    if (!ext) throw new UserError('To nie jest zdjęcie JPG, PNG, GIF ani WEBP.');
    if (this.list(section).length >= CALLOUT_IMAGE_MAX_COUNT) throw new UserError(`Limit to ${CALLOUT_IMAGE_MAX_COUNT} zdjęć.`);
    // nazwa z panelu bywa ścieżką z Windows (C:\…) — serwer na Linuksie nie rozdzieli jej sam przez path.basename
    const base = (original.split(/[\\/]/).pop() ?? '')
      .replace(/\.[^.]*$/, '')
      .replace(/ł/g, 'l')
      .replace(/Ł/g, 'L')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/^[._]+|_+$/g, '')
      .slice(0, 80);
    const name = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}-${base}.${ext}`;
    const dir = this.sectionDir(section);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), data);
    return this.list(section).find((i) => i.name === name)!;
  }

  /** Pełna ścieżka pliku albo null — tylko nazwy w formacie sklepu (bez „..”, ukośników itp.). */
  filePath(name: string, section = 1): string | null {
    if (!NAME_RE.test(name)) return null;
    const p = path.join(this.sectionDir(section), name);
    return fs.existsSync(p) ? p : null;
  }

  mime(name: string): string {
    return MIME[name.split('.').pop() ?? ''] ?? 'application/octet-stream';
  }

  remove(name: string, section = 1): void {
    const p = this.filePath(name, section);
    if (p) fs.rmSync(p, { force: true });
  }

  /** Usuwa wszystkie zdjęcia sekcji (przy usuwaniu sekcji); podkatalogów innych sekcji nie rusza. */
  removeSection(section: number): void {
    for (const img of this.list(section)) this.remove(img.name, section);
    if (section !== 1) fs.rmSync(this.sectionDir(section), { recursive: true, force: true });
  }

  /** Z szansą `chance` ścieżka losowego zdjęcia, inaczej (albo gdy nie ma zdjęć) null. */
  pick(chance: number, random: () => number = Math.random, section = 1): string | null {
    if (!(random() < chance)) return null;
    const all = this.list(section);
    if (all.length === 0) return null;
    const img = all[Math.min(all.length - 1, Math.floor(random() * all.length))]!;
    return path.join(this.sectionDir(section), img.name);
  }
}
