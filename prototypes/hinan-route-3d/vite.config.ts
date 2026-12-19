import { defineConfig } from 'vite'

// base を相対にしておくと、Capacitor でアプリに包んだときもそのまま動く
export default defineConfig({ base: './', build: { target: 'es2022' } })
