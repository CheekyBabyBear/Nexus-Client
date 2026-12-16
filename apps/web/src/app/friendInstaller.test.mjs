// node --test apps/web/src/app/friendInstaller.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { friendInstallerCmd, safeServerUrl } from './friendInstaller.js';

test('builds the site address into the installer', () => {
  const f = friendInstallerCmd('https://nexus-client.tail0000.ts.net/');
  assert.match(f, /^@echo off\r\n/);
  assert.ok(f.includes('set "NEXUS_SERVER=https://nexus-client.tail0000.ts.net"\r\n'));
  assert.ok(f.includes("installer\\add-friend-pc.ps1') -Server $env:NEXUS_SERVER"));
  // Every line ends in CRLF, as cmd.exe expects.
  assert.equal(f.split('\n').every((l, i, all) => i === all.length - 1 || l.endsWith('\r')), true);
});

test('the PowerShell marker appears exactly once as a whole line', () => {
  const f = friendInstallerCmd('https://a.example');
  assert.equal(f.split('#NEXUS-POWERSHELL#').length, 2);
  assert.ok(f.includes('\r\n#NEXUS-POWERSHELL#\r\n'));
  // The batch part ends before the PowerShell part.
  assert.ok(f.indexOf('exit /b\r\n#NEXUS-POWERSHELL#') > 0);
});

test('refuses addresses cmd.exe could misread', () => {
  for (const bad of ['http://a.example', 'https://a.example/"&calc', 'https://a.example/%PATH%', 'https://a b', '', 'https://a.example/^x']) {
    assert.throws(() => safeServerUrl(bad), bad);
  }
  assert.equal(safeServerUrl('https://a.example:8443/nexus/'), 'https://a.example:8443/nexus');
});
