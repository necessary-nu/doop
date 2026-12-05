/* `react-dom` for integration packages: the app's own ReactDOM (createPortal, flushSync). The
   build writes this module, every name ReactDOM has and its default (integrationEntries in
   ./vitePlugin.ts), since it is CommonJS and `export *` cannot read its names. */
export {}
