const fs = require('node:fs');
const path = require('node:path');
const { communityFileEpisode, seriesEpisodes, COMMUNITY_EXTRA } = require('./community-matching.cjs');

const SUBTITLE_EXTENSIONS = new Set(['.ass', '.ssa', '.srt', '.vtt', '.smi', '.sami']);
const FORMAT_RANK = { '.ass': 60, '.ssa': 50, '.srt': 40, '.vtt': 30, '.smi': 20, '.sami': 10 };

/**
 * Normalizes a subtitle filename into a numeric template skeleton so sibling
 * episodes with matching naming patterns (including differing CRC32 or v2 tags)
 * can be paired reliably.
 */
function fileSkeleton(filePath) {
  const base = path.basename(String(filePath || '')).normalize('NFKC').replace(/\.[a-z0-9]+$/i, '');
  const clean = base
    .replace(/\[[0-9a-f]{8}\]/gi, ' ')
    .replace(/(\d)v\d+(?=$|[^a-z0-9])/gi, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  const numbers = clean.match(/\d+(?:\.\d+)?/g) || [];
  const skeleton = clean.replace(/\d+(?:\.\d+)?/g, '#').toLowerCase();
  return { clean, skeleton, numbers };
}

function affixesSimilarity(a, b) {
  const left = a.toLowerCase(), right = b.toLowerCase();
  let prefix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) suffix++;
  return prefix + suffix;
}

/**
 * Finds the subtitle file in the same directory as `basePath` that matches
 * `targetEpisode`. Returns the full path, or null when no match is found.
 */
function findMatchingLocalSubtitle({ basePath = '', fromEpisode = null, targetEpisode = null } = {}) {
  const target = Number(targetEpisode);
  if (!basePath || !Number.isFinite(target) || target < 0) return null;

  const resolvedBase = path.resolve(String(basePath));
  const dir = path.dirname(resolvedBase);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  const baseName = path.basename(resolvedBase);
  const baseExt = path.extname(resolvedBase).toLowerCase();
  const baseParsed = communityFileEpisode(baseName);
  const baseSkel = fileSkeleton(resolvedBase);
  const from = fromEpisode != null && Number.isFinite(Number(fromEpisode)) ? Number(fromEpisode) : baseParsed.episode;

  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!SUBTITLE_EXTENSIONS.has(ext)) continue;
    if (COMMUNITY_EXTRA.test(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (path.resolve(fullPath) === resolvedBase) continue;
    candidates.push({ file: fullPath, name: entry.name, ext });
  }
  if (!candidates.length) return null;

  // Run seriesEpisodes across the base file and unparsed candidates to catch
  // custom numbering patterns (e.g., "Show 01 sub.smi", "Show 02 sub.smi").
  const baseEntry = { file: resolvedBase, name: baseName, parsed: baseParsed };
  const pool = candidates.map(item => ({ ...item, parsed: communityFileEpisode(item.name), skel: fileSkeleton(item.name) }));
  const inferred = seriesEpisodes([baseEntry, ...pool.filter(item => item.parsed.episode == null)]);
  for (const item of pool) {
    if (item.parsed.episode == null && inferred.has(item)) {
      item.parsed = { ...item.parsed, episode: inferred.get(item) };
    }
  }

  const matched = [];
  for (const item of pool) {
    let exactTemplate = false;
    if (item.skel.skeleton === baseSkel.skeleton && item.skel.numbers.length === baseSkel.numbers.length) {
      const differing = item.skel.numbers
        .map((num, idx) => (Number(num) !== Number(baseSkel.numbers[idx]) ? idx : -1))
        .filter(idx => idx >= 0);
      if (differing.length === 1) {
        const slot = differing[0];
        const candNum = Number(item.skel.numbers[slot]);
        const baseNum = Number(baseSkel.numbers[slot]);
        if (candNum === target && (from == null || baseNum === from || candNum !== from)) {
          exactTemplate = true;
        }
      }
    }

    const candEpisode = exactTemplate ? target : item.parsed.episode;
    if (candEpisode !== target) continue;

    // Respect season markers when present so S02E02 isn't picked for S01E02.
    if (baseParsed.season != null) {
      if (item.parsed.season != null && item.parsed.season !== baseParsed.season) continue;
    } else if ((item.parsed.season || 1) > 1) {
      continue;
    }

    const version = Math.min(9, Number(item.name.match(/(?:\d|[ _.-])v(\d+)(?=[ ._\]-]|$)/i)?.[1]) || 0);
    matched.push({
      ...item,
      exactTemplate: Number(exactTemplate),
      seasonMatch: Number(baseParsed.season != null ? item.parsed.season === baseParsed.season : item.parsed.season == null),
      similarity: affixesSimilarity(baseSkel.clean, item.skel.clean),
      sameExt: Number(item.ext === baseExt),
      quality: (FORMAT_RANK[item.ext] || 0) + version
    });
  }

  if (!matched.length) return null;
  matched.sort((a, b) =>
    b.exactTemplate - a.exactTemplate ||
    b.seasonMatch - a.seasonMatch ||
    b.similarity - a.similarity ||
    b.sameExt - a.sameExt ||
    b.quality - a.quality ||
    a.name.localeCompare(b.name)
  );
  return matched[0].file;
}

module.exports = { findMatchingLocalSubtitle, fileSkeleton, SUBTITLE_EXTENSIONS };
