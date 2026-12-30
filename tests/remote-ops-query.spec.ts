import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { productionQuery } from '../src/remote-ops/query.ts'

it('runs literal file and process queries and preserves pipeline failures', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'remote-query-'))
  const run = (text: string) => execFileSync('/bin/sh', ['-c', productionQuery(text)], {
    cwd, encoding: 'utf8', stdio: 'pipe', timeout: 3000,
  })
  try {
    writeFileSync(join(cwd, "service's log"), 'warn\ninfo\nerror\nwarn\n')
    expect(run(`ls -la | grep -F "service's log"`)).toContain("service's log")
    expect(run(`cat "service's log" | grep -E 'warn|error' | sort | uniq -c | wc -l`).trim()).toBe('2')
    expect(run(`tail -n 2 "service's log" | head -1`)).toBe('error\n')
    expect(run(`find . -type f -name '* log'`)).toBe("./service's log\n")
    expect(run('df -h .')).toContain('%')
    expect(run('du -sh .')).toMatch(/\s\.\n$/)
    expect(run(`ps aux | grep -E '^[^ ]+ +${process.pid} ' | wc -l`).trim()).toBe('1')
    expect(() => run('cat missing.log | wc -l')).toThrow()
    writeFileSync(join(cwd, 'input'), '$(printf expanded); whoami > file\n')
    expect(run(`grep -F '$(printf expanded); whoami > file' input`)).toBe('$(printf expanded); whoami > file\n')
  } finally { rmSync(cwd, { recursive: true, force: true }) }
})

it.each([
  ['systemctl status api.service', /systemctl.*--no-pager.*status.*api\.service/],
  ['journalctl -u api --since \"1 hour ago\" -n 50', /journalctl.*--no-pager.*api.*1 hour ago/],
  ['docker stats api', /docker.*stats.*--no-stream.*api/],
  ['docker container exec api ps aux', /docker.*exec.*api.*ps.*aux/],
  ['docker logs --tail 50 api | grep -i error', /logs.*--tail.*50.*api.*\|.*grep.*-i.*error/],
  ['docker inspect --format \"{{.State.Status}}\" api', /inspect.*--format.*State\.Status.*api/],
])('builds a noninteractive remote query for %s', (input, expected) => {
  expect(productionQuery(input)).toMatch(expected)
})

it.each([
  'rm -f file', 'ls > file', 'ps aux; reboot', 'ls && id', 'ls || true', 'pwd\nwhoami', 'ls &', 'cat < file',
  'cat $(id)', 'cat `id`', 'ls "$HOME"', 'cat "unterminated', 'ls |', '| ps', 'ls | tee file', 'ls | bash',
  'cat log | grep x | xargs rm', 'sh -c "ls"', 'sudo ls', '/tmp/ls', 'dh', 'find . -delete', 'find . -fprint file',
  `find . '-ex'ec ls '{}' +`, 'find . -execdir pwd {} +', 'cat log | sort -rofile', 'sort --compress-program=cmd',
  'uniq input output', 'sed -i s/a/b/ file', 'sed -n "1p;w new" file', 'date -s now', 'hostname newname', 'ss -K',
  'systemctl restart api', 'systemctl status --host=other api', 'journalctl --vacuum-time=1d', 'journalctl --rotate',
  'docker restart app', 'docker compose up', 'docker --host remote ps', 'docker ps -H other', 'docker system prune',
  'docker exec --privileged app ls', 'docker exec app sh -c "cat log"', 'docker exec app /tmp/ps', 'docker exec app find / -delete',
  'docker exec app docker ps', 'docker exec app cat log | sort -o file', 'docker container exec app rm file',
])('refuses unsafe or unrecognized production syntax: %s', input => {
  expect(() => productionQuery(input)).toThrow(expect.objectContaining({ code: 'resource_not_allowed' }))
})
