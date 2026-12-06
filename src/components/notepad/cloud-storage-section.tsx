'use client'

/**
 * V10.12 — Settings → Cloud save, below the connection:
 *
 *  - Per-note sync (Firebase only): store each note / deck / quiz as its own
 *    content-hashed cloud record instead of one whole-pad snapshot;
 *  - Storage: text vs embedded images, the heaviest notes, and the single
 *    pre-sync backup (restore / delete).
 */
import { useEffect, useMemo, useState } from 'react'
import { Download, HardDrive, Layers, Loader2 } from 'lucide-react'
import { downloadFullBackup } from '@/lib/notepad/backup-export'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { useNotepadStore } from '@/lib/notepad/store'
import { computeStorageStats } from '@/lib/notepad/storage-stats'
import { formatBytes as formatSize } from '@/lib/notepad/image'

/** the shared formatter never goes below 1 KB — an empty total should say so */
const formatBytes = (n: number) => (n === 0 ? '0 KB' : formatSize(n))
import {
  deletePresyncBackup,
  presyncBackupSize,
  restorePresyncBackup,
  setCacheAll,
  setRecordMode,
  useSyncStore,
} from '@/lib/notepad/sync'

function Row({ label, value, testId }: { label: string; value: string; testId?: string }) {
  return (
    <div className="flex items-center justify-between gap-3 text-xs" data-testid={testId}>
      <span className="text-muted-foreground">{label}</span>
      <span className="tabular-nums">{value}</span>
    </div>
  )
}

export function CloudStorageSection() {
  const enabled = useSyncStore((s) => s.enabled)
  const provider = useSyncStore((s) => s.config.provider)
  const records = useSyncStore((s) => s.records)
  const cacheAll = useSyncStore((s) => s.cacheAll)
  const syncing = useSyncStore((s) => s.status === 'syncing')
  const syncMessage = useSyncStore((s) => s.message)

  const subjects = useNotepadStore((s) => s.subjects)
  const chapters = useNotepadStore((s) => s.chapters)
  const notes = useNotepadStore((s) => s.notes)
  const flashcards = useNotepadStore((s) => s.flashcards)
  const quizzes = useNotepadStore((s) => s.quizzes)
  const stats = useMemo(
    () => computeStorageStats({ subjects, chapters, notes, flashcards, quizzes }),
    [subjects, chapters, notes, flashcards, quizzes],
  )

  const [backup, setBackup] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [cacheBusy, setCacheBusy] = useState(false)
  const [note, setNote] = useState('')
  useEffect(() => {
    let live = true
    void presyncBackupSize().then((n) => live && setBackup(n))
    return () => {
      live = false
    }
  }, [notes])

  const toggleCache = async (on: boolean) => {
    setCacheBusy(true)
    setNote(on ? 'Downloading every note…' : 'Syncing first…')
    const r = await setCacheAll(on)
    setCacheBusy(false)
    setNote(r.ok ? '' : r.message)
  }

  const downloadAll = async () => {
    setCacheBusy(true)
    setNote('Downloading every note…')
    const r = await downloadFullBackup()
    setCacheBusy(false)
    setNote(r.ok ? `Backup saved: ${r.notes} notes, ${r.flashcards} flashcards, ${r.quizzes} quizzes.` : 'Some notes could not be downloaded — check your connection and try again.')
  }

  const toggleRecords = async (on: boolean) => {
    setBusy(true)
    setNote(on ? 'Uploading notes one by one…' : 'Syncing, then switching back to whole-pad sync…')
    const r = await setRecordMode(on)
    setBusy(false)
    setNote(r.ok ? '' : r.message)
  }

  const pct = stats.totalChars ? Math.round((stats.imageChars / stats.totalChars) * 100) : 0
  const firebaseOn = enabled && provider === 'firebase'

  return (
    <>
      {firebaseOn && (
        <section className="mt-4" data-testid="per-note-sync-section">
          <div className="flex items-center justify-between gap-3 rounded-lg border p-3">
            <div className="min-w-0">
              <p className="flex items-center gap-1.5 text-sm font-medium">
                <Layers className="h-4 w-4" /> Per-note sync
                <span className="rounded bg-muted px-1 text-[10px] font-normal text-muted-foreground">beta</span>
              </p>
              <p className="text-xs text-muted-foreground">
                Each note is saved separately and split into pieces, so an edit only uploads what changed and
                images are stored once. Saves Firebase quota on big pads.
              </p>
            </div>
            {busy ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
            ) : (
              <Switch
                checked={records}
                disabled={syncing}
                onCheckedChange={(on) => void toggleRecords(on)}
                aria-label="Per-note sync"
                data-testid="per-note-sync-switch"
              />
            )}
          </div>
          {(note || (records && syncMessage)) && (
            <p className="mt-1.5 text-[11px] text-muted-foreground" data-testid="per-note-sync-note">
              {note || syncMessage}
            </p>
          )}
          {records && !note && (
            <p className="mt-1.5 text-[11px] text-muted-foreground/80">
              Turn this on for every device that uses this pad — devices follow automatically when they next open it.
            </p>
          )}

          {records && (
            <>
              {/* V10.15 — cloud mode: keep only recently opened notes on this device */}
              <div className="mt-2 flex items-center justify-between gap-3 rounded-lg border p-3">
                <div className="min-w-0">
                  <p className="flex items-center gap-1.5 text-sm font-medium">
                    <HardDrive className="h-4 w-4" /> Cache notes on device
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {cacheAll
                      ? 'Every note is kept here, so the whole pad works offline.'
                      : 'Only the 30 most recently opened notes are kept here; others download when you open them.'}
                  </p>
                </div>
                {cacheBusy ? (
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                ) : (
                  <Switch
                    checked={cacheAll}
                    disabled={syncing || busy}
                    onCheckedChange={(on) => void toggleCache(on)}
                    aria-label="Cache notes on device"
                    data-testid="cache-notes-switch"
                  />
                )}
              </div>
              {!cacheAll && (
                <p className="mt-1.5 text-[11px] text-muted-foreground/80">
                  Saves space, not data: a note full of images still downloads in full when opened.
                </p>
              )}
              <Button
                variant="outline"
                size="sm"
                className="mt-2 w-full gap-1.5"
                disabled={cacheBusy}
                onClick={() => void downloadAll()}
                data-testid="download-all-notes"
              >
                <Download className="h-4 w-4" /> Download all notes (backup .json)
              </Button>
            </>
          )}
        </section>
      )}

      <section className="mt-4" data-testid="storage-section">
        <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          <HardDrive className="h-3.5 w-3.5" /> Storage
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground/80">What this pad takes up on the device and in the cloud.</p>
        <div className="mt-2 space-y-1.5 rounded-lg border p-3">
          <Row label="Total" value={formatBytes(stats.totalChars)} testId="storage-total" />
          <div className="h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
            <div className="h-full bg-primary/70" style={{ width: `${pct}%` }} />
          </div>
          <Row label="Text" value={formatBytes(stats.textChars)} testId="storage-text" />
          <Row
            label={`Images (${stats.imageCount})`}
            value={`${formatBytes(stats.imageChars)} · ${pct}%`}
            testId="storage-images"
          />
          {stats.cloudOnly > 0 && (
            <Row
              label="Still in the cloud"
              value={`${stats.cloudOnly} note${stats.cloudOnly === 1 ? '' : 's'}${cacheAll ? ' · downloading' : ''}`}
              testId="storage-cloud-only"
            />
          )}
          {stats.uniqueImageChars < stats.imageChars * 0.95 && (
            <Row label="Images, repeats counted once" value={formatBytes(stats.uniqueImageChars)} />
          )}
          {stats.biggest.length > 0 && stats.biggest[0].chars > 50_000 && (
            <div className="pt-1.5">
              <p className="text-[11px] font-medium text-muted-foreground">Largest notes</p>
              <ul className="mt-1 space-y-0.5">
                {stats.biggest
                  .filter((b) => b.chars > 50_000)
                  .map((b) => (
                    <li key={b.id} className="flex justify-between gap-3 text-[11px]">
                      <span className="truncate">{b.title}</span>
                      <span className="shrink-0 tabular-nums text-muted-foreground">
                        {formatBytes(b.chars)}
                        {b.images ? ` · ${b.images} img` : ''}
                      </span>
                    </li>
                  ))}
              </ul>
            </div>
          )}
        </div>

        {backup ? (
          <div className="mt-2 rounded-lg border p-3" data-testid="presync-backup">
            <Row label="Pre-sync backup" value={formatBytes(backup)} />
            <p className="mt-1 text-[11px] text-muted-foreground/80">
              Saved before the last cloud download replaced this pad. Deleted automatically after the next good sync.
            </p>
            <div className="mt-2 flex gap-2">
              <Button
                variant="outline"
                size="sm"
                className="flex-1"
                onClick={async () => {
                  if (await restorePresyncBackup()) setNote('Backup restored — it will be uploaded on the next sync.')
                }}
              >
                Restore
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="flex-1"
                onClick={async () => {
                  await deletePresyncBackup()
                  setBackup(0)
                }}
              >
                Delete
              </Button>
            </div>
          </div>
        ) : null}
      </section>
    </>
  )
}
