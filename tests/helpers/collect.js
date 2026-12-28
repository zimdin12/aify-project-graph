// Collects with the real language servers and imports the result, as `apg code-intel collect --import` does.
import { runCollection } from '../../mcp/stdio/code-intel/runner.js';
import { importCodeIntelEnvelope } from '../../mcp/stdio/ingest/code-intel/importer.js';
import { runCodeIntelCmd } from '../../mcp/stdio/code-intel/cli/code-intel-cmd.js';

/** `extra` goes to the collector as it is: a time budget, which the command does not offer. */
export async function collect({ repoRoot, language, scope = 'all', files = [], operations = ['definitions', 'references', 'diagnostics'], ...extra }) {
  let envelope; let imported;
  const exitCode = await runCodeIntelCmd([
    'collect', language, '--project-root', repoRoot, ...(files.length ? ['--scope', 'files', '--files', ...files] : ['--scope', scope]),
    '--operations', operations.join(','), '--import',
  ], {
    collect: async (request) => { envelope = await runCollection({ ...request, ...extra }); return envelope; },
    importEnvelope: (result, db) => { imported = importCodeIntelEnvelope(result, db); return imported; },
  });
  if (exitCode !== 0) throw new Error(`collect ${language} ended with ${exitCode}: ${JSON.stringify(envelope?.errors ?? envelope?.status)}`);
  return { status: envelope.status, session: envelope.session, imported };
}
