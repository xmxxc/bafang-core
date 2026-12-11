import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const docker = `#!/bin/sh
set -eu
case "$1" in
  inspect)
    case "$3" in
      *Config.Image*) echo bafang-core:previous ;;
      *) cat running-image ;;
    esac ;;
  image)
    if [ "$#" -eq 5 ]; then
      case "$5" in
        *:candidate) echo id-candidate ;;
        *:rollback) echo id-rollback ;;
      esac
    fi ;;
  tag) ;;
  compose)
    case " $* " in
      *" config --format json ") echo '{"core-host-bind":""}' ;;
      *" config --services ") printf 'core\\nredis\\nmigrate\\n' ;;
      *" ps "*) echo core-id ;;
      *" exec -T postgres "*) echo backup ;;
      *" up -d "*" core ")
        echo "$BAFANG_CORE_TAG $*" >> runs
        echo "id-$BAFANG_CORE_TAG" > running-image ;;
      *" exec -T core wget "*"/v1/health ")
        echo "health $(cat running-image)" >> runs ;;
      *" exec -T core sh -c "*"src/market/redis-probe.ts"*)
        echo "probe-file $(cat running-image)" >> runs
        case "$OLD_PROBE" in
          missing) echo missing ;;
          exec-failed) exit 1 ;;
          *) echo present ;;
        esac ;;
      *" exec -T core node --import tsx src/market/redis-probe.ts ")
        echo "redis $(cat running-image)" >> runs
        case "$(cat running-image)" in
          id-candidate) test "$PROBE_RESULT" = pass ;;
          id-rollback) test "$OLD_PROBE" = pass ;;
          *) exit 2 ;;
        esac ;;
    esac ;;
  *) exit 2 ;;
esac
`;

it.each([
  {
    scenario: 'checks candidate Redis before promotion',
    oldMarket: false,
    oldProbe: 'pass',
    outcome: 'deployed',
  },
  {
    scenario: 'rolls back a first market deploy with HTTP health only',
    oldMarket: false,
    oldProbe: 'pass',
    outcome: 'rolled-back',
  },
  {
    scenario: 'rolls back an existing overlay with an image predating the probe',
    oldMarket: true,
    oldProbe: 'missing',
    outcome: 'rolled-back',
  },
  {
    scenario: 'checks old Redis before accepting a rollback',
    oldMarket: true,
    oldProbe: 'pass',
    outcome: 'rolled-back',
  },
  {
    scenario: 'fails rollback when old Redis is unreachable',
    oldMarket: true,
    oldProbe: 'fail',
    outcome: 'rollback-failed',
  },
  {
    scenario: 'fails rollback when Docker exec cannot check for the old probe',
    oldMarket: true,
    oldProbe: 'exec-failed',
    outcome: 'rollback-failed',
  },
])(
  '$scenario',
  ({ oldMarket, oldProbe, outcome }) => {
    const dir = mkdtempSync(join(tmpdir(), 'market-deploy-'));
    const script = resolve('scripts/deploy/remote-update.sh');
    const active = join(dir, 'compose.prod.market.yaml');
    const incoming = join(dir, '.compose.prod.market.incoming.yaml');
    const promote = outcome === 'deployed';
    try {
      writeFileSync(join(dir, 'docker'), docker, { mode: 0o755 });
      writeFileSync(
        join(dir, '.env.production'),
        'BAFANG_CORE_IMAGE=bafang-core\nBAFANG_CORE_TAG=previous\n',
      );
      writeFileSync(join(dir, 'compose.prod.yaml'), '');
      writeFileSync(join(dir, 'running-image'), 'id-previous\n');
      writeFileSync(incoming, 'candidate overlay\n');
      if (oldMarket) writeFileSync(active, 'previous overlay\n');

      const result = spawnSync('sh', [script, dir, 'bafang-core', 'candidate', '2', '3'], {
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          PROBE_RESULT: promote ? 'pass' : 'fail',
          OLD_PROBE: oldProbe,
        },
        encoding: 'utf8',
        timeout: 12_000,
      });
      expect(result.status, result.stdout + result.stderr).toBe(promote ? 0 : 1);
      const commands = readFileSync(join(dir, 'runs'), 'utf8');
      expect(commands).toMatch(/health id-candidate\nredis id-candidate\n/);
      const env = readFileSync(join(dir, '.env.production'), 'utf8');
      const history = readFileSync(join(dir, 'deploy-history.log'), 'utf8');
      if (promote) {
        expect(history).toMatch(/candidate deployed\n$/);
        expect(env).toContain('BAFANG_CORE_TAG=candidate');
        expect(readFileSync(active, 'utf8')).toBe('candidate overlay\n');
        expect(existsSync(incoming)).toBe(false);
      } else {
        expect(history).toContain(`previous@id-previous ${outcome}\n`);
        expect(env).toContain(
          `BAFANG_CORE_TAG=${outcome === 'rolled-back' ? 'rollback' : 'previous'}`,
        );
        expect(commands).toContain('health id-rollback');
        expect(commands.includes('probe-file id-rollback')).toBe(oldMarket);
        expect(commands.includes('redis id-rollback')).toBe(
          oldMarket && (oldProbe === 'pass' || oldProbe === 'fail'),
        );
        const rollback = commands.split('\n').find((line) => line.startsWith('rollback '));
        expect(rollback?.includes('-f compose.prod.market.yaml')).toBe(oldMarket);
        expect(existsSync(active)).toBe(oldMarket);
        if (oldMarket) expect(readFileSync(active, 'utf8')).toBe('previous overlay\n');
        expect(readFileSync(incoming, 'utf8')).toBe('candidate overlay\n');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  15_000,
);
