import { profileAdd } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { libraryKeys, previewImport, saveToUserLibrary } from '../api/rig.js';
import { useCan, useClient } from '../api/session.js';
import { useRigRun } from '../api/use-rig-run.js';
import { describeError } from '../lib/command-errors.js';
import { Button } from '../ui/button.js';
import dialog from '../ui/dialog.module.css';
import styles from './library-import-dialog.module.css';

export interface LibraryImportBatchProps {
  files: readonly File[];
  onChooseAgain: () => void;
  onClose: () => void;
}

type Destination = 'mine' | 'venue';

type Outcome =
  'saved' | 'updated' | 'replacedInBatch' | 'addedToVenue' | 'alreadyInVenue' | 'failed';

interface FileResult {
  outcome: Outcome;
  name?: string;
  warnings: string[];
  reason?: string;
}

/**
 * Import several fixture files in one go, with no per-file review: each is converted and stored
 * straight away. A file that fails is listed with its reason and the rest carry on. Closing the
 * dialog stops after the file in progress.
 */
export function LibraryImportBatch({ files, onChooseAgain, onClose }: LibraryImportBatchProps) {
  const { t } = useTranslation();
  const client = useClient();
  const can = useCan();
  const run = useRigRun();
  const queryClient = useQueryClient();
  const [results, setResults] = useState<FileResult[]>([]);
  const [state, setState] = useState<'idle' | 'running' | 'done'>('idle');
  const stopped = useRef(false);

  useEffect(() => {
    stopped.current = false;
    return () => {
      stopped.current = true;
    };
  }, []);

  const importAll = async (destination: Destination) => {
    setState('running');
    const done: FileResult[] = [];
    // A library entry is keyed by maker and model, so a second one replaces the first.
    const names = new Set<string>();
    for (const file of files) {
      if (stopped.current) break;
      try {
        const { profile, warnings } = await previewImport(client, file, { filename: file.name });
        const name = `${profile.manufacturer} ${profile.model}`;
        let outcome: Outcome;
        if (destination === 'mine') {
          const saved = await saveToUserLibrary(client, profile);
          if (names.has(saved.key)) outcome = 'replacedInBatch';
          else outcome = saved.created ? 'saved' : 'updated';
          names.add(saved.key);
        } else {
          const added = await run(profileAdd, profile);
          outcome = added.created ? 'addedToVenue' : 'alreadyInVenue';
        }
        done.push({ outcome, name, warnings });
      } catch (error) {
        const described = describeError(t, error);
        done.push({
          outcome: 'failed',
          warnings: [],
          reason: [described.message, ...described.details].join(' '),
        });
      }
      setResults([...done]);
    }
    if (destination === 'mine') {
      await queryClient.invalidateQueries({ queryKey: libraryKeys.all });
    }
    setState('done');
  };

  const failed = results.filter((r) => r.outcome === 'failed').length;

  return (
    <>
      <p className={styles.summary} role="status">
        {state === 'idle'
          ? t('libraryPanel.import.batch.chosen', { count: files.length })
          : state === 'running'
            ? t('libraryPanel.import.batch.progress', {
                done: results.length,
                total: files.length,
              })
            : t('libraryPanel.import.batch.finished', {
                imported: results.length - failed,
                failed,
              })}
      </p>
      <ul className={styles.batch} aria-label={t('libraryPanel.import.batch.listLabel')}>
        {files.map((file, index) => {
          const result = results[index];
          return (
            <li key={`${index}-${file.name}`}>
              <span className={styles.batchFile}>{file.name}</span>
              {result ? (
                <span className={result.outcome === 'failed' ? styles.batchFailed : undefined}>
                  {t(`libraryPanel.import.batch.outcome.${result.outcome}`, {
                    name: result.name,
                    reason: result.reason,
                  })}
                </span>
              ) : null}
              {result && result.warnings.length > 0 ? (
                <details className={styles.warnings}>
                  <summary>
                    {t('libraryPanel.import.warnings', { count: result.warnings.length })}
                  </summary>
                  <ul>
                    {result.warnings.map((w, i) => (
                      <li key={`${i}-${w}`}>{w}</li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </li>
          );
        })}
      </ul>

      <div className={dialog.footer}>
        <Button size="touch" onClick={onClose}>
          {state === 'idle'
            ? t('common.cancel')
            : state === 'running'
              ? t('libraryPanel.import.batch.stop')
              : t('common.close')}
        </Button>
        {state !== 'running' ? (
          <Button size="touch" onClick={onChooseAgain}>
            {t('libraryPanel.import.batch.chooseOthers')}
          </Button>
        ) : null}
        {state === 'idle' && can('library.edit') ? (
          <>
            <Button size="touch" onClick={() => void importAll('venue')}>
              {t('libraryPanel.import.batch.addAllToVenue')}
            </Button>
            <Button size="touch" variant="primary" onClick={() => void importAll('mine')}>
              {t('libraryPanel.import.batch.saveAllToMine')}
            </Button>
          </>
        ) : null}
      </div>
    </>
  );
}
