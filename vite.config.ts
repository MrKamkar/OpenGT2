import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  build: {
    target: 'es2022',
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'inspector-tools',
              test: /[\\/]src[\\/](?:tools|ui[\\/](?:explorer|tools|imageViewer|carCatalog))[\\/]/,
              priority: 30,
            },
            {
              name: 'renderer-views',
              test: /[\\/]src[\\/](?:renderer|ui[\\/](?:carViewer|trackViewer|drive|race))[\\/]/,
              priority: 25,
            },
            {
              name: 'physics-game-audio',
              test: /[\\/]src[\\/](?:physics|game|audio)[\\/]/,
              priority: 20,
            },
            {
              name: 'formats-io',
              test: /[\\/]src[\\/](?:formats|io|assets|workers)[\\/]/,
              priority: 15,
            },
          ],
        },
      },
    },
  },
  worker: {
    format: 'es',
  },
});
