import { z } from 'zod';

// Beacon's pages may not build code as they run (Content-Security-Policy, SPEC §14). zod would try
// it once and log an error in the browser console before falling back. Imported before any schema.
z.config({ jitless: true });
