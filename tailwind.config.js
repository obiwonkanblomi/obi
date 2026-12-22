/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./src/**/*.{js,jsx,ts,tsx}'],
  presets: [require('nativewind/preset')],
  theme: {
    extend: {
      colors: {
        accent: '#3D8EFF',
        background: '#0A0A0A',
        surface: '#141414',
        border: '#2A2A2A',
      },
    },
  },
  plugins: [],
};
