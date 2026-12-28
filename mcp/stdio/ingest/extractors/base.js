/** `framework: { name, language }` is for a plugin that tests for a named web framework; the rest apply to a whole language. */
export function createFrameworkPlugin(plugin) {
  if (!plugin?.name || typeof plugin.detect !== 'function' || typeof plugin.enrich !== 'function') {
    throw new Error('framework plugin requires name, detect(), and enrich()');
  }

  return plugin;
}

/** `waiting` holds the files that are left out until they are committed. A plugin lists the project's files itself, so it must leave them out there. */
export async function applyFrameworkPlugins({ repoRoot, result, plugins = [], waiting = new Set() }) {
  let current = {
    nodes: [...(result?.nodes ?? [])],
    edges: [...(result?.edges ?? [])],
    refs: [...(result?.refs ?? [])],
  };

  for (const plugin of plugins) {
    if (await plugin.detect({ repoRoot, result: current })) {
      const next = await plugin.enrich({ repoRoot, result: current, waiting });
      current = {
        nodes: [...(next?.nodes ?? current.nodes)],
        edges: [...(next?.edges ?? current.edges)],
        refs: [...(next?.refs ?? current.refs)],
      };
    }
  }

  return current;
}
