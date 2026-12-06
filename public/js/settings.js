'use strict';

const serverList = document.getElementById('managed-server-list');
const serverStatus = document.getElementById('server-manager-status');
const serverFile = document.getElementById('server-config-file');

async function refreshManagedServers() {
  const response = await fetch('/api/embed-config');
  const config = await response.json();
  if (!response.ok) throw new Error(config.error || 'Could not load player servers.');
  serverList.replaceChildren();
  const providers = Array.isArray(config.providers) ? config.providers : [];
  const animeProviders = Array.isArray(config.animeProviders) ? config.animeProviders : [];

  const allEntries = [
    ...providers.map(p => ({ ...p, category: 'Movies & TV' })),
    ...animeProviders.map(p => ({ ...p, category: 'Anime (MAL)' }))
  ];

  if (!allEntries.length) {
    const empty = document.createElement('p');
    empty.className = 'section-note';
    empty.textContent = 'No servers configured.';
    serverList.append(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  allEntries.forEach(provider => {
    const row = document.createElement('div');
    row.className = 'managed-server-row';
    const name = document.createElement('strong');
    name.textContent = provider.name;
    const tag = document.createElement('span');
    tag.textContent = `${provider.id} · ${provider.category}`;
    row.append(name, tag);
    fragment.append(row);
  });
  serverList.append(fragment);
}

document.getElementById('server-import-form').addEventListener('submit', async event => {
  event.preventDefault();
  const file = serverFile.files[0];
  if (!file) return;
  serverStatus.textContent = 'Importing server configuration…';
  try {
    const response = await fetch('/api/embed-servers/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: await file.text() })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Import failed.');
    serverStatus.textContent = 'Imported ' + result.count + ' server(s).';
    serverFile.value = '';
    await refreshManagedServers();
  } catch (error) {
    serverStatus.textContent = error.message || 'Could not import server configuration.';
  }
});

void refreshManagedServers().catch(error => {
  serverStatus.textContent = error.message || 'Could not load player servers.';
});
