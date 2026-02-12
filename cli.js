#!/usr/bin/env node

/**
 * nginx-pretty - Safely format and apply NGINX config files
 * Never modifies originals unless user confirms. Shows diff, validates with nginx -t.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');

const DEFAULT_CONFIG = '/etc/nginx/sites-available/default';

/** User-specific temp path so we can write without sudo (avoids EACCES when /tmp/tmp_nginx_formatted.conf is root-owned). */
function getTempPath() {
  const user = process.env.USER || process.env.USERNAME || String(process.getuid?.() || 'tmp');
  return path.join(os.tmpdir(), `nginx-pretty-${user}-formatted.conf`);
}

/** Path to nginxbeautifier CLI (index.js), same as NGINX_BEAUTIFIER in bash.sh. */
function getNginxBeautifierPath() {
  return path.join(path.dirname(require.resolve('nginxbeautifier')), 'index.js');
}

/** Run nginxbeautifier on file in place, like bash: "$NODE_BIN" "$NGINX_BEAUTIFIER" -i "$FORMATTED_TMP". */
function runNginxBeautifier(formattedTmpPath) {
  return new Promise((resolve, reject) => {
    const nodeBin = process.execPath;
    const ngxBeautifier = getNginxBeautifierPath();
    const proc = spawn(nodeBin, [ngxBeautifier, '-f', formattedTmpPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    proc.stderr.on('data', (d) => (err += d.toString()));
    proc.on('error', (e) => reject(e));
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(err || `nginxbeautifier exited ${code}`));
    });
  });
}

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {
    file: null,
    checkOnly: false,
    dryRun: false,
    noPrompt: false,
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--default' || args[i] === '-d') {
      opts.file = DEFAULT_CONFIG;
    } else if (args[i] === '--file' || args[i] === '-f') {
      opts.file = args[++i] || DEFAULT_CONFIG;
    } else if (args[i] === '--check-only' || args[i] === '--dry-run') {
      opts.checkOnly = true;
      opts.dryRun = true;
    } else if (args[i] === '--no-prompt') {
      opts.noPrompt = true;
    } else if (args[i] === '--help' || args[i] === '-h') {
      printHelp();
      process.exit(0);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`
nginx-pretty - Safely format and apply NGINX config files

Usage: nginx-pretty [OPTIONS]

  Run with no options to show this help. Use --default or --file to target a config.

Options:
  --default, -d        Use the default config file (/etc/nginx/sites-available/default)
  --file, -f <path>    Config file path
  --check-only         Show diff only, do not prompt or apply
  --dry-run            Same as --check-only
  --no-prompt          Apply without prompting (for CI; use with caution)
  --help, -h           Show this help
`);
}

function runDiff(fileA, fileB) {
  return new Promise((resolve, reject) => {
    const proc = spawn('diff', ['-u', fileA, fileB], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    proc.stdout.on('data', (d) => (out += d.toString()));
    proc.stderr.on('data', (d) => (err += d.toString()));
    proc.on('close', (code) => {
      if (code === 0) {
        resolve(null);
      } else if (code === 1) {
        resolve(out || '(files differ)');
      } else {
        reject(new Error(err || `diff exited ${code}`));
      }
    });
  });
}

/** Copy src to dest using sudo (for /etc/nginx and similar). */
function runSudoCopy(src, dest) {
  return new Promise((resolve, reject) => {
    const proc = spawn('sudo', ['cp', src, dest], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    proc.stderr.on('data', (d) => (err += d.toString()));
    proc.on('error', (e) => reject(e));
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(err || `sudo cp exited ${code}`));
    });
  });
}

/** Run nginx -t with sudo so it works when nginx is only on root's PATH. */
function runNginxTest() {
  return new Promise((resolve, reject) => {
    const proc = spawn('sudo', ['nginx', '-t'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    proc.stdout.on('data', (d) => (out += d.toString()));
    proc.stderr.on('data', (d) => (err += d.toString()));
    proc.on('error', (e) => reject(e));
    proc.on('close', (code) => {
      if (code === 0) resolve(true);
      else resolve(false);
    });
  });
}

function prompt(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve((answer || '').trim().toLowerCase());
    });
  });
}

function main() {
  const opts = parseArgs();

  if (opts.file == null) {
    printHelp();
    process.exit(0);
  }

  const originalPath = path.resolve(opts.file);

  console.log('🧪 Running nginx-pretty...');

  const tempPath = getTempPath();
  try {
    fs.unlinkSync(tempPath);
  } catch (_) {}

  let originalContent;
  try {
    originalContent = fs.readFileSync(originalPath, 'utf8');
  } catch (e) {
    console.error('❌ Cannot read file:', originalPath);
    console.error(e.message);
    process.exit(1);
  }

  console.log('📄 Copying original file to:', tempPath);
  try {
    fs.writeFileSync(tempPath, originalContent, { mode: 0o644 });
  } catch (e) {
    console.error('❌ Cannot write temp file:', tempPath);
    console.error(e.message);
    process.exit(1);
  }

  console.log('🆕 Ensuring', tempPath, 'is writable...');
  console.log('🎨 Formatting the copied config...');
  console.log('Working on file:', tempPath);

  runNginxBeautifier(tempPath)
    .then(() => {
      console.log('Success.');
      console.log('');
      return runDiff(originalPath, tempPath);
    })
    .then((diffOutput) => {
      if (diffOutput === null) {
        console.log('🔍 Showing unified diff (ORIGINAL vs FORMATTED):');
        console.log('✅ No changes detected.');
        try {
          fs.unlinkSync(tempPath);
        } catch (_) {}
        process.exit(0);
        return;
      }

      console.log('🔍 Showing unified diff (ORIGINAL vs FORMATTED):');
      console.log(diffOutput);
      console.log('❌ Changes detected. Review diff and rerun if needed.');

      if (opts.checkOnly || opts.dryRun) {
        console.log('ℹ️  Dry run / check-only: not applying.');
        try {
          fs.unlinkSync(tempPath);
        } catch (_) {}
        process.exit(0);
        return;
      }

      const doApply = () => {
        runSudoCopy(tempPath, originalPath)
          .catch((e) => {
            console.error('❌ Failed to apply config:', e.message);
            try {
              fs.unlinkSync(tempPath);
            } catch (_) {}
            process.exit(1);
          })
          .then(() => runNginxTest())
          .then((ok) => {
            try {
              fs.unlinkSync(tempPath);
            } catch (_) {}
            if (ok) {
              console.log('🚀 Config test passed. You can now reload NGINX');
              console.log('   Run: sudo service nginx reload to apply the changes');
            } else {
              console.log(
                '⚠️  Config was applied but nginx -t reported issues. Review your config. \n Run: sudo nginx -t to see the issues.'
              );
            }
          })
          .catch((e) => {
            try {
              fs.unlinkSync(tempPath);
            } catch (_) {}
            if (e.code === 'ENOENT') {
              console.log('✅ Config applied. (nginx not found on PATH; run sudo nginx -t and sudo service nginx reload on a server with NGINX.)');
            } else {
              console.error('❌ nginx -t failed:', e.message);
            }
          });
      };

      if (opts.noPrompt) {
        doApply();
      } else {
        console.log('');
        prompt('⚠️  Do you want to apply the formatted config? (yes/no): ')
          .then((answer) => {
            if (answer === 'yes' || answer === 'y') {
              doApply();
            } else {
              console.log('❌ Skipping apply step. Review diff and rerun if needed.');
              try {
                fs.unlinkSync(tempPath);
              } catch (_) {}
              process.exit(0);
            }
          });
      }
    })
    .catch((err) => {
      console.error('❌', err.message);
      try {
        fs.unlinkSync(tempPath);
      } catch (_) {}
      process.exit(1);
    });
}

main();
