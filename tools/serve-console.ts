import { createRunTransport } from '#perfeng/bff';
import { loadNamedTls } from '#perfeng/bff-named-profile';
import { readFile } from 'node:fs/promises';
import { startConsole, startNamedConsole } from './console-server.ts';

const [, , certificate, privateKey, portArgument = '4310'] = process.argv;
if (!certificate || !privateKey) throw new Error('Usage: node tools/serve-console.ts CERT.pem KEY.pem [port]');
const port = Number(portArgument);
if (!/^\d+$/.test(portArgument) || !Number.isInteger(port) || port > 65535) throw new Error('Invalid Console port');
const {
  PERFENG_CONSOLE_PROFILE: profile,
  PERFENG_UPSTREAM_ORIGIN: upstream,
  PERFENG_UPSTREAM_TOKEN_FILE: tokenFile,
  PERFENG_UPSTREAM_CA_FILE: caFile,
  PERFENG_CONSOLE_ORIGIN: consoleOrigin,
  PERFENG_ISSUER: issuer,
  PERFENG_ISSUER_CA_FILE: issuerCaFile,
  PERFENG_LOGIN_KEY_FILE: loginKeyFile,
  PERFENG_DELEGATE_KEY_FILE: delegateKeyFile,
} = process.env;

if (profile === 'named') {
  if (!consoleOrigin || !issuer || !issuerCaFile || !loginKeyFile || !delegateKeyFile || !upstream || !caFile ||
      tokenFile !== undefined || port === 0) throw new Error('Invalid named profile settings');
  const tls = loadNamedTls(certificate, privateKey);
  const { origin, stop } = await startNamedConsole({
    ...tls,
    port,
    consoleOrigin,
    issuer,
    issuerCaFile,
    loginKeyFile,
    delegateKeyFile,
    upstreamOrigin: upstream,
    upstreamCaFile: caFile,
  });
  const retire = () => {
    void stop().catch(() => {
      console.error('[console-defect] Named listener shutdown failed');
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', retire);
  process.once('SIGTERM', retire);
  console.error('Console URL', origin);
} else {
  if (profile !== undefined || consoleOrigin || issuer || issuerCaFile || loginKeyFile || delegateKeyFile)
    throw new Error('Set PERFENG_CONSOLE_PROFILE=named to enable named trust');
  if ((upstream || tokenFile || caFile) && !(upstream && tokenFile && caFile))
    throw new Error('Configure all three upstream settings');
  const [cert, key] = await Promise.all([readFile(certificate), readFile(privateKey)]);
  const runs = upstream && tokenFile && caFile ? createRunTransport({ origin: upstream, tokenFile, caFile }) : undefined;
  const { origin, code } = await startConsole({ cert, key, port, ...(runs ? { runs } : {}) });
  console.error('Console URL', origin);
  // Deliver the one-use code only to the operator terminal.
  console.error('Pairing code', code);
}
