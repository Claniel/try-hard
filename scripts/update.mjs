// Reads the public achievements page and the public GitHub API, then redraws README.md and assets/try-hard.svg.
// Run it with a token in GITHUB_TOKEN (the one GitHub Actions gives every workflow is enough).
// If a source cannot be read, the last known value from data.json is kept, so a bad day never wipes progress.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const USER = process.env.TRY_HARD_USER || 'Claniel';
const TOKEN = process.env.GITHUB_TOKEN || '';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataFile = join(root, 'data.json');
const previous = existsSync(dataFile) ? JSON.parse(readFileSync(dataFile, 'utf8')) : {};

const TIER_NAMES = ['Default', 'Bronze', 'Silver', 'Gold'];

// Every achievement that can still be earned, with what GitHub asks for each tier.
const ACHIEVEMENTS = [
  { slug: 'pull-shark', name: 'Pull Shark', emoji: '🦈', how: 'Public pull requests you opened that got merged', tiers: [2, 16, 128, 1024], unit: 'merged pull requests', metric: 'merged' },
  { slug: 'galaxy-brain', name: 'Galaxy Brain', emoji: '🧠', how: 'Answers in Discussions that were marked as the answer', tiers: [2, 8, 16, 32], unit: 'accepted answers', metric: 'answers' },
  { slug: 'starstruck', name: 'Starstruck', emoji: '⭐', how: 'Stars on one of your own repositories', tiers: [16, 128, 512, 4096], unit: 'stars on the best repo', metric: 'stars' },
  { slug: 'pair-extraordinaire', name: 'Pair Extraordinaire', emoji: '👯', how: 'Merged pull requests with commits you wrote together with someone else', tiers: [1, 10, 24, 48], unit: 'co-authored commits', one: 'co-authored commit', metric: 'pairs' },
  { slug: 'quickdraw', name: 'Quickdraw', emoji: '🤠', how: 'Close an issue or pull request within 5 minutes of opening it', tiers: [1], unit: 'times', metric: null },
  { slug: 'yolo', name: 'YOLO', emoji: '🎲', how: 'Merge a pull request without a review', tiers: [1], unit: 'times', metric: null },
  { slug: 'public-sponsor', name: 'Public Sponsor', emoji: '💖', how: 'Sponsor someone in public through GitHub Sponsors', tiers: [1], unit: 'times', metric: null },
];

async function api(path, init = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'try-hard-tracker',
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
      ...(init.headers || {}),
    },
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

async function graphql(query) {
  const out = await api('/graphql', { method: 'POST', body: JSON.stringify({ query }) });
  if (out.errors) throw new Error(JSON.stringify(out.errors));
  return out.data;
}

/** Earned achievements and tiers, straight from the public profile, which is what GitHub itself shows. */
async function earnedFromProfile() {
  const res = await fetch(`https://github.com/${USER}?tab=achievements`, { headers: { 'User-Agent': 'try-hard-tracker' } });
  if (!res.ok) throw new Error(`profile: HTTP ${res.status}`);
  const html = await res.text();
  const earned = {};
  const card = new RegExp(`<a href="/${USER}\\?achievement=([a-z0-9-]+)&amp;tab=achievements"[^>]*>(.*?)</a>`, 'gs');
  for (const [, slug, inner] of html.matchAll(card)) {
    const tier = /achievement-tier-label[^>]*>\s*x(\d)\s*</.exec(inner);
    earned[slug] = Math.max(earned[slug] || 0, tier ? Number(tier[1]) : 1);
  }
  if (!Object.keys(earned).length && !/achievement/i.test(html)) throw new Error('profile: no achievements block');
  return earned;
}

async function mergedPullRequests() {
  // Public ones only, so every run counts the same thing whoever's token it uses.
  return (await api(`/search/issues?q=${encodeURIComponent(`author:${USER} type:pr is:merged is:public`)}&per_page=1`)).total_count;
}

async function acceptedAnswers() {
  const data = await graphql(`{ user(login: "${USER}") { repositoryDiscussionComments(onlyAnswers: true) { totalCount } } }`);
  return data.user.repositoryDiscussionComments.totalCount;
}

async function bestRepo() {
  const repos = await api(`/users/${USER}/repos?per_page=100&type=owner`);
  const own = repos.filter((r) => !r.fork).sort((a, b) => b.stargazers_count - a.stargazers_count);
  return own.length ? { name: own[0].name, stars: own[0].stargazers_count } : { name: null, stars: 0 };
}

/** Commits with a "Co-authored-by" line that pairs this user with a different person. GitHub's own squash trailer naming you twice does not count. */
async function pairedCommits() {
  const found = new Set();
  const search = async (q) => (await api(`/search/commits?q=${encodeURIComponent(q)}&per_page=100`)).items || [];
  const me = USER.toLowerCase();
  const coAuthors = (message) => [...message.matchAll(/^co-authored-by:\s*([^<\n]*)<([^>\n]*)>/gim)]
    .map(([, name, mail]) => `${name} ${mail}`.toLowerCase());
  const isMe = (who) => who.includes(me);
  for (const item of await search(`"co-authored-by" author:${USER}`)) {
    if (coAuthors(item.commit.message).some((who) => !isMe(who))) found.add(item.sha);
  }
  for (const item of await search(`"co-authored-by: ${USER}"`)) {
    const author = (item.author?.login || '').toLowerCase();
    if (author && author !== me && coAuthors(item.commit.message).some(isMe)) found.add(item.sha);
  }
  return found.size;
}

async function attempt(name, fn) {
  try {
    return await fn();
  } catch (error) {
    console.warn(`kept the last ${name}: ${error.message}`);
    return previous[name];
  }
}

const now = {
  earned: await attempt('earned', earnedFromProfile),
  merged: await attempt('merged', mergedPullRequests),
  answers: await attempt('answers', acceptedAnswers),
  best: await attempt('best', bestRepo),
  pairs: await attempt('pairs', pairedCommits),
};
now.stars = now.best?.stars ?? 0;

// Only touch the files when something really changed, so the history stays a list of real steps forward.
const keyOf = (d) => JSON.stringify({ earned: d.earned, merged: d.merged, answers: d.answers, best: d.best, pairs: d.pairs });
const changed = keyOf(now) !== keyOf(previous);
const since = changed ? new Date().toISOString().slice(0, 10) : previous.since;

const rows = ACHIEVEMENTS.map((a) => {
  const have = a.metric ? now[a.metric] ?? 0 : null;
  const tier = now.earned?.[a.slug] || 0;
  const next = tier < a.tiers.length ? a.tiers[tier] : null;
  const from = tier ? a.tiers[tier - 1] : 0;
  let share;
  if (next === null) share = 1;
  else if (have === null) share = 0;
  else share = Math.max(0, Math.min(1, (have - from) / (next - from)));
  return { ...a, have, tier, next, share };
});
const totalTiers = ACHIEVEMENTS.reduce((n, a) => n + a.tiers.length, 0);
const doneTiers = rows.reduce((n, r) => n + r.tier, 0);

// A small picture per row keeps the table narrow and looks the same on every font and phone.
const BAR_W = 96;
const BAR_H = 8;
const barSvg = (share, maxed) => {
  const fill = share > 0 ? `<rect width="${Math.max(BAR_H, Math.round(BAR_W * share))}" height="${BAR_H}" rx="${BAR_H / 2}" fill="url(#g)"/>` : '';
  const stops = maxed
    ? '<stop offset="0" stop-color="#3dffa2"/><stop offset="1" stop-color="#3dd6ff"/>'
    : '<stop offset="0" stop-color="#ff7a18"/><stop offset="0.55" stop-color="#ff3d6e"/><stop offset="1" stop-color="#b14dff"/>';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${BAR_W}" height="${BAR_H}" viewBox="0 0 ${BAR_W} ${BAR_H}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="0">${stops}</linearGradient></defs><rect width="${BAR_W}" height="${BAR_H}" rx="${BAR_H / 2}" fill="#8b949e" fill-opacity="0.25"/>${fill}</svg>\n`;
};
const tierLabel = (r) => {
  if (!r.tier) return 'Not yet';
  if (r.tiers.length === 1) return 'Earned ✅';
  return `${r.tier === 1 ? 'Default' : `x${r.tier} ${TIER_NAMES[r.tier - 1]}`}${r.tier === r.tiers.length ? ' 👑' : ''}`;
};
const nextGoal = (r) => {
  if (r.next === null) return r.tiers.length === 1 ? 'Done' : 'Maxed out 👑';
  if (r.have === null) return 'Do it once';
  if (r.have >= r.next) return 'Reached, waiting for GitHub to show it';
  const unit = r.next === 1 && r.one ? r.one : r.unit;
  return r.tier === 0 ? `Unlock at ${r.next} ${unit}` : `x${r.tier + 1} at ${r.next} ${unit}`;
};
const progress = (r) => {
  const maxed = r.next === null;
  const pct = Math.round(r.share * 100);
  const img = `<img src="assets/bars/${r.slug}.svg" width="${BAR_W}" height="${BAR_H}" alt="${pct}%">`;
  if (r.have === null) return `${r.tier ? 'done' : 'not yet'}<br>${img}`;
  return `${r.have}${r.next !== null ? `&nbsp;/&nbsp;${r.next}` : ''}<br>${img}`;
};

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function svg() {
  const W = 840;
  const rowH = 58;
  const top = 150;
  const H = top + rows.length * rowH + 30;
  const pct = doneTiers / totalTiers;
  const parts = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Try Hard: ${doneTiers} of ${totalTiers} achievement tiers">`);
  parts.push(`<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0d1117"/><stop offset="1" stop-color="#161b22"/></linearGradient>
  <linearGradient id="fire" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#ff7a18"/><stop offset="0.55" stop-color="#ff3d6e"/><stop offset="1" stop-color="#b14dff"/></linearGradient>
  <linearGradient id="done" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#3dffa2"/><stop offset="1" stop-color="#3dd6ff"/></linearGradient>
</defs>`);
  parts.push(`<rect width="${W}" height="${H}" rx="18" fill="url(#bg)" stroke="#30363d"/>`);
  parts.push(`<text x="32" y="62" font-family="Segoe UI, Helvetica, Arial, sans-serif" font-size="40" font-weight="800" fill="url(#fire)" letter-spacing="3">TRY HARD</text>`);
  parts.push(`<text x="34" y="90" font-family="Segoe UI, Helvetica, Arial, sans-serif" font-size="15" fill="#8b949e">Every GitHub achievement, every tier. Earned for real.</text>`);
  parts.push(`<text x="${W - 32}" y="62" text-anchor="end" font-family="Segoe UI, Helvetica, Arial, sans-serif" font-size="34" font-weight="800" fill="#e6edf3">${doneTiers}<tspan font-size="20" fill="#8b949e"> / ${totalTiers} tiers</tspan></text>`);
  parts.push(`<rect x="32" y="108" width="${W - 64}" height="12" rx="6" fill="#21262d"/>`);
  parts.push(`<rect x="32" y="108" width="${Math.max(12, (W - 64) * pct)}" height="12" rx="6" fill="url(#fire)"/>`);
  rows.forEach((r, i) => {
    const y = top + i * rowH;
    const maxed = r.next === null;
    parts.push(`<text x="32" y="${y + 22}" font-family="Segoe UI, Helvetica, Arial, sans-serif" font-size="17" font-weight="700" fill="#e6edf3">${esc(r.name)}</text>`);
    // one dot per tier, lit when earned
    r.tiers.forEach((_, t) => {
      const lit = t < r.tier;
      parts.push(`<circle cx="${250 + t * 22}" cy="${y + 16}" r="7" fill="${lit ? ['#3dffa2', '#cd7f32', '#c0c0c0', '#ffd700'][t] : '#21262d'}" stroke="${lit ? 'none' : '#30363d'}"/>`);
    });
    const barX = 350;
    const barW = W - barX - 190;
    parts.push(`<rect x="${barX}" y="${y + 10}" width="${barW}" height="12" rx="6" fill="#21262d"/>`);
    if (r.share > 0) parts.push(`<rect x="${barX}" y="${y + 10}" width="${Math.max(12, barW * r.share)}" height="12" rx="6" fill="${maxed ? 'url(#done)' : 'url(#fire)'}"/>`);
    const right = maxed ? (r.tiers.length === 1 ? 'Earned' : 'Maxed') : r.have === null ? 'Not yet' : `${r.have} / ${r.next}`;
    parts.push(`<text x="${W - 32}" y="${y + 22}" text-anchor="end" font-family="Segoe UI, Helvetica, Arial, sans-serif" font-size="15" font-weight="700" fill="${maxed ? '#3dffa2' : '#e6edf3'}">${esc(right)}</text>`);
    parts.push(`<text x="32" y="${y + 42}" font-family="Segoe UI, Helvetica, Arial, sans-serif" font-size="12.5" fill="#8b949e">${esc(r.how)}</text>`);
  });
  parts.push('</svg>');
  return `${parts.join('\n')}\n`;
}

function readme() {
  const table = rows.map((r) => `| ${r.emoji} **${r.name}** | ${r.how} | ${tierLabel(r)} | ${progress(r)} | ${nextGoal(r)} |`).join('\n');
  const best = now.best?.name ? ` (best so far: [${now.best.name}](https://github.com/${USER}/${now.best.name}))` : '';
  return `<div align="center">

# 🔥 Try Hard

**Every GitHub achievement. Every tier. No shortcuts.**

<img src="assets/try-hard.svg" alt="Try Hard progress: ${doneTiers} of ${totalTiers} achievement tiers" width="100%">

**${doneTiers} of ${totalTiers} tiers unlocked** · see them live on [my profile](https://github.com/${USER}?tab=achievements)

</div>

## 🏆 The board

| Badge | What it takes | Tier now | Progress | Next goal |
|---|---|---|---|---|
${table}

Starstruck counts the stars on one repository${best}. Tiers go Default, then x2 Bronze, x3 Silver and x4 Gold, the same way GitHub shows them.

## 📜 The rules

Everything on this board is earned for real. No fake pull requests, no bought or swapped stars, no sock puppet accounts, no spam. Real fixes for real projects, real answers to real questions.

## 🕰️ Out of reach

| Badge | Why |
|---|---|
| 🧊 Arctic Code Vault Contributor | Retired. It was for code in the 2020 GitHub Archive Program. |
| 🚁 Mars 2020 Contributor | Retired. It was for code used in the Mars 2020 helicopter mission. |
| ❤️ Heart On Your Sleeve | Not released. GitHub showed the art, but nobody can earn it yet. |
| 🧙 Open Sourcerer | Not released. GitHub showed the art, but nobody can earn it yet. |

## ⚙️ How it updates

Once a week a small script ([scripts/update.mjs](scripts/update.mjs)) reads my public achievements page and the public GitHub API, then redraws this page and the card above. It only commits when a number really moved${since ? `, and the last move was on ${since}` : ''}.

Want your own? Fork it, set \`TRY_HARD_USER\` in [the workflow](.github/workflows/update.yml) to your username, and run it once.
`;
}

writeFileSync(join(root, 'assets', 'try-hard.svg'), svg());
mkdirSync(join(root, 'assets', 'bars'), { recursive: true });
for (const r of rows) writeFileSync(join(root, 'assets', 'bars', `${r.slug}.svg`), barSvg(r.share, r.next === null));
writeFileSync(join(root, 'README.md'), readme());
writeFileSync(dataFile, `${JSON.stringify({ ...now, since }, null, 2)}\n`);
console.log(`${doneTiers}/${totalTiers} tiers · merged ${now.merged} · answers ${now.answers} · stars ${now.stars} · pairs ${now.pairs} · earned ${JSON.stringify(now.earned)}${changed ? ' · changed' : ''}`);
