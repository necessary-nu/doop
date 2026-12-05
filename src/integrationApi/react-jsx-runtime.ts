/* `react/jsx-runtime` for integration packages: the app's own. The build writes this module,
   every name the runtime has and its default (integrationEntries in ./vitePlugin.ts), since it
   is CommonJS and `export *` cannot read its names. */
export {}
