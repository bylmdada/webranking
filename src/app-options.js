function parseBoolean(value) {
  if (typeof value !== 'string') {
    return false;
  }

  // Anything unrecognised must stop the run: reading a typo like "treu" as false would submit for real.
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['', '0', 'false', 'no', 'off'].includes(normalized)) return false;
  throw new Error(`DRY_RUN="${value}" is not a boolean; use true/false, 1/0, yes/no or on/off`);
}

function resolveModules(argv, env) {
  const allowed = ['audit', 'gsc', 'inspect', 'visit', 'search', 'indexing', 'indexnow'];
  const flags = argv.filter((arg) => arg.endsWith('-only'));
  if (flags.length > 1) throw new Error('Choose only one --*-only flag');
  for (const arg of argv) {
    if (arg !== '--dry-run' && !allowed.some((name) => arg === `--${name}-only`)) {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (argv.includes('--audit-only')) return ['audit'];
  if (argv.includes('--gsc-only')) return ['gsc'];
  if (argv.includes('--inspect-only')) return ['inspect'];
  if (argv.includes('--visit-only')) return ['visit'];
  if (argv.includes('--search-only')) return ['search'];
  if (argv.includes('--indexing-only')) return ['indexing'];
  if (argv.includes('--indexnow-only')) return ['indexnow'];

  const envModules = env.RUN_MODULES;
  if (envModules) {
    const modules = envModules
      .split(',')
      .map((moduleName) => moduleName.trim())
      .filter(Boolean);
    if (!modules.length || modules.some((name) => !allowed.includes(name))) {
      throw new Error(`RUN_MODULES must use: ${allowed.join(',')}`);
    }
    return [...new Set(modules)];
  }

  return ['audit'];
}

function getAppOptions(argv = process.argv.slice(2), env = process.env) {
  const envDryRun = parseBoolean(env.DRY_RUN); // evaluated first so a typo is reported even with --dry-run
  return {
    modules: resolveModules(argv, env),
    // `npm run x --dry-run` (no `--`) never reaches argv; npm only exposes it as npm_config_dry_run.
    dryRun: argv.includes('--dry-run') || env.npm_config_dry_run === 'true' || envDryRun,
  };
}

function isDryRun(argv = process.argv.slice(2), env = process.env) {
  return getAppOptions(argv, env).dryRun;
}

module.exports = {
  getAppOptions,
  isDryRun,
  parseBoolean,
};
