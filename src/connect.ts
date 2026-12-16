// Sign in to integrations that use a browser login (Gmail, Google Drive, Linear, …).
//
//   npm run connect                 sign in to every switched-on service that needs it
//   npm run connect -- gmail drive  sign in to these
//   npm run connect -- --signout gmail
import { Integrations } from "./integrations.js";

const args = process.argv.slice(2);
const signOut = args.includes("--signout");
const names = args.filter((a) => !a.startsWith("--"));

const integrations = await Integrations.load();
const targets = names.length
  ? names
  : integrations.status.filter((s) => s.needsSignIn).map((s) => s.name);

if (!targets.length) {
  const signInCapable = integrations.signInServers();
  console.log(
    signInCapable.length
      ? "Nothing needs signing in right now."
      : 'No switched-on integrations use browser sign-in. Remove "disabled": true from one in mcp.json first.',
  );
}

for (const name of targets) {
  try {
    if (signOut) {
      await integrations.signOut(name);
      console.log(`✓ Signed out of ${name}.`);
      continue;
    }
    console.log(`Connecting ${name}…`);
    const st = await integrations.signIn(name);
    console.log(st.ok ? `✓ ${name} connected (${st.tools} tools).` : `✗ ${name}: ${st.message}`);
  } catch (e) {
    console.log(`✗ ${name}: ${(e as Error).message}`);
  }
}

for (const s of integrations.status) {
  console.log(`  ${s.ok ? "✓" : "✗"} ${s.name}${s.ok ? ` (${s.tools} tools)` : ` — ${s.message}`}`);
}
await integrations.close();
process.exit(0);
