import type { Config } from 'tailwindcss';

const config: Config = {
  content: ['./app/**/*.{ts,tsx}', './components/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        surface: '#0b0f14',
        panel: '#131a22',
        line: '#22303c',
        ink: '#e6edf3',
        muted: '#8b9bb0',
        ok: '#2ea043',
        warn: '#d29922',
        bad: '#f85149',
      },
    },
  },
  plugins: [],
};

export default config;
