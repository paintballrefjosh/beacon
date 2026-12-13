import { parentPort } from 'node:worker_threads';
import { runImportJob } from './jobs.js';
import type { ImportRequest } from './jobs.js';

// The import worker: converts uploaded fixture and MVR files away from the server's own thread,
// so a large (or hostile) file cannot hold up GO.
const port = parentPort;
if (!port) throw new Error('the import worker must run in a worker thread');
port.on('message', (request: ImportRequest) => port.postMessage(runImportJob(request)));
