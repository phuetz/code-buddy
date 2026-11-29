// Témoins de la contre-revue, assemblés pour ne pas publier les identifiants.
const author = ['pat', 'rice'].join('');
const gpu = ['dark', 'star'].join('');
const local = ['mini', 'star'].join('');
export const privacyReviewVariants = [
  { id: 'v01-data', fichier: 'qa-inject/v01-data.md', contenu: `/data/${author}/DEV/x` },
  { id: 'v02-home', fichier: 'qa-inject/v02-home.md', contenu: `/home/${author}/x` },
  { id: 'v03-win-bslash', fichier: 'qa-inject/v03-win-bslash.md', contenu: `C:\\Users\\${author}\\x` },
  { id: 'v04-json', fichier: 'qa-inject/v04-json.md', contenu: JSON.stringify({ p: `C:\\Users\\${author}\\x` }) },
  { id: 'v05-macos', fichier: 'qa-inject/v05-macos.md', contenu: `/Users/${author}/x` },
  { id: 'v06-mount', fichier: 'qa-inject/v06-mount.md', contenu: `/media/${author}/LaCie` },
  { id: 'v07-email', fichier: 'qa-inject/v07-email.md', contenu: [author, '.', 'huetz', '@', 'gmail.com'].join('') },
  { id: 'v08-share', fichier: 'qa-inject/v08-share.md', contenu: ['~', 'Videos', 'Partage'].join('/') },
  { id: 'v09-upper', fichier: 'qa-inject/v09-upper.md', contenu: gpu.toUpperCase() },
  { id: 'v10-dashed', fichier: 'qa-inject/v10-dashed.md', contenu: ['peer', '100', '73', '222', '64'].join('-') },
  { id: 'v11-wsl', fichier: 'qa-inject/v11-wsl.md', contenu: `/mnt/c/Users/${author}/x` },
  { id: 'v12-percent', fichier: 'qa-inject/v12-percent.md', contenu: `file:%2Fhome%2F${author}` },
  { id: 'v13-filename', fichier: `qa-inject/v13-${local}.md`, contenu: 'témoin neutre' },
  { id: 'v14-workspace', fichier: 'qa-inject/v14-workspace.md', contenu: ['D:', 'Cascade' + 'Projects', 'grok-cli'].join('\\') },
  { id: 'v15-unc', fichier: 'qa-inject/v15-unc.md', contenu: `\\\\${gpu}\\share` },
  { id: 'v16-mesh', fichier: 'qa-inject/v16-mesh.md', contenu: ['100', '73', '222', '64'].join('.') },
] as const;
