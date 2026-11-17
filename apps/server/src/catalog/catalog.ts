import { join } from 'node:path';
import { ShowRepo } from './show-repo.js';
import { SnapshotRepo } from './snapshot-repo.js';
import { VenueRepo } from './venue-repo.js';

/** The venue, show and snapshot repositories under one data directory. */
export class Catalog {
  readonly venues: VenueRepo;
  readonly shows: ShowRepo;
  readonly snapshots: SnapshotRepo;

  constructor(
    dataDir: string,
    now: () => number = Date.now,
    onError?: (error: unknown, id: string) => void,
  ) {
    const backupDir = join(dataDir, 'backups');
    this.venues = new VenueRepo({ dir: join(dataDir, 'venues'), backupDir, now, onError });
    this.shows = new ShowRepo({ dir: join(dataDir, 'shows'), backupDir, now, onError });
    this.snapshots = new SnapshotRepo(join(dataDir, 'snapshots'), now);
  }

  close(): void {
    this.venues.close();
    this.shows.close();
  }
}
