import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    // Claude starts dist/talk_to_figma_mcp/server.js: the session keeper, which runs the server (docs/one-version.md).
    'talk_to_figma_mcp/server': 'src/talk_to_figma_mcp/session-keeper.ts',
    'talk_to_figma_mcp/tools-server': 'src/talk_to_figma_mcp/server.ts',
    'talk_to_figma_mcp/relaunch-plugin': 'src/talk_to_figma_mcp/relaunch-plugin.ts',
    socket: 'src/socket.ts',
  },
  format: ['cjs', 'esm'],
  dts: true,
  // Sessions that open during a build still find what Claude starts.
  clean: ['!talk_to_figma_mcp/server.js'],
  outDir: 'dist',
  target: 'node18',
  sourcemap: true,
  minify: false,
  splitting: false,
  bundle: true,
}); 