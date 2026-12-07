// Imported first by every webos script: a failure prints one line, not a stack trace.
process.on('uncaughtException', (err) => {
  console.error(`\nerror: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
