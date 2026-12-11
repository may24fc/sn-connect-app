import type { Config } from 'tailwindcss';

const config: Config = {
  darkMode: 'class',
  content: ['./src/**/*.{js,ts,jsx,tsx,mdx}', '../../packages/ui/src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        // Sidebar - Light theme (White/Slate)
        sidebar: {
          DEFAULT: '#FFFFFF',
          foreground: '#18181B', // Zinc 900
          hover: '#F4F4F5', // Zinc 100
          accent: '#F8FAFC', // Slate 50
          'accent-foreground': '#0F172A', // Slate 900
          muted: '#71717A', // Zinc 500
          border: '#E4E4E7', // Zinc 200
        },

        // Primary — SN teal (shared with the public SN brand)
        primary: {
          50: '#F1F7F9',
          100: '#E2EFF3',
          200: '#C2DDE5',
          300: '#99C0CE',
          400: '#7AAAAE',
          500: '#6099AC',
          600: '#457E92',
          700: '#2D6577',
          800: '#175063',
          900: '#103E4D',
          950: '#0A2B36',
          DEFAULT: '#175063',
          foreground: '#FFFFFF',
        },

        // Semantic Colors
        success: {
          50: '#ECFDF5',
          500: '#10B981',
          600: '#059669',
          DEFAULT: '#16A34A',
          foreground: '#FFFFFF',
        },
        warning: {
          50: '#FFFBEB',
          500: '#F59E0B',
          600: '#D97706',
          DEFAULT: '#F59E0B',
          foreground: '#FFFFFF',
        },
        error: {
          50: '#FEF2F2',
          500: '#EF4444',
          600: '#DC2626',
          DEFAULT: '#E11D48',
          foreground: '#FFFFFF',
        },

        // Neutral - Zinc Scale (use CSS variables so dark mode switches automatically)
        background: 'rgb(var(--background) / <alpha-value>)',
        foreground: 'rgb(var(--foreground) / <alpha-value>)',
        muted: {
          DEFAULT: 'rgb(var(--muted) / <alpha-value>)',
          foreground: 'rgb(var(--muted-foreground) / <alpha-value>)',
        },
        card: {
          DEFAULT: 'rgb(var(--card) / <alpha-value>)',
          foreground: 'rgb(var(--card-foreground) / <alpha-value>)',
        },
        popover: {
          DEFAULT: 'rgb(var(--popover) / <alpha-value>)',
          foreground: 'rgb(var(--popover-foreground) / <alpha-value>)',
        },
        accent: {
          DEFAULT: 'rgb(var(--accent) / <alpha-value>)',
          foreground: 'rgb(var(--accent-foreground) / <alpha-value>)',
        },
        destructive: {
          DEFAULT: 'rgb(var(--destructive) / <alpha-value>)',
          foreground: 'rgb(var(--destructive-foreground) / <alpha-value>)',
        },
        border: 'rgb(var(--border) / <alpha-value>)',
        input: 'rgb(var(--input) / <alpha-value>)',
        ring: 'rgb(var(--ring) / <alpha-value>)',
      },

      fontFamily: {
        sans: ['var(--font-body)', 'system-ui', '-apple-system', 'sans-serif'],
        heading: ['var(--font-heading)', 'system-ui', '-apple-system', 'sans-serif'],
        mono: ['JetBrains Mono', 'Menlo', 'monospace'],
      },

      fontSize: {
        xs: ['var(--font-size-xs)', { lineHeight: 'var(--line-height-xs)' }],
        sm: ['var(--font-size-sm)', { lineHeight: 'var(--line-height-sm)' }],
        base: ['var(--font-size-base)', { lineHeight: 'var(--line-height-base)' }],
        lg: ['var(--font-size-lg)', { lineHeight: 'var(--line-height-lg)' }],
        xl: ['var(--font-size-xl)', { lineHeight: 'var(--line-height-xl)' }],
        '2xl': ['var(--font-size-2xl)', { lineHeight: 'var(--line-height-2xl)' }],
        '3xl': ['var(--font-size-3xl)', { lineHeight: 'var(--line-height-3xl)' }],
        '4xl': ['var(--font-size-4xl)', { lineHeight: 'var(--line-height-4xl)' }],
      },

      letterSpacing: {
        tightest: '-0.02em',
        tighter: '-0.01em',
      },

      spacing: {
        '18': '4.5rem',
        '88': '22rem',
        sidebar: '16rem',
        'sidebar-collapsed': '4rem',
        header: '4rem',
      },

      borderRadius: {
        lg: '0.5rem',
        md: '0.375rem',
        sm: '0.25rem',
      },

      boxShadow: {
        card: '0 1px 2px 0 rgb(0 0 0 / 0.03)',
        'card-hover': '0 2px 4px 0 rgb(0 0 0 / 0.05)',
        dropdown: '0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)',
        sheet: '-4px 0 15px -3px rgb(0 0 0 / 0.1)',
      },

      animation: {
        'fade-in': 'fade-in 0.15s ease-out',
        'slide-in': 'slide-in 0.2s ease-out',
        'slide-up': 'slide-up 0.2s ease-out',
        'slide-in-right': 'slide-in-right 0.3s cubic-bezier(0.16, 1, 0.3, 1)',
        'slide-out-right': 'slide-out-right 0.25s cubic-bezier(0.16, 1, 0.3, 1)',
        'overlay-in': 'overlay-in 0.3s cubic-bezier(0.16, 1, 0.3, 1)',
        'overlay-out': 'overlay-out 0.25s cubic-bezier(0.16, 1, 0.3, 1)',
        skeleton: 'skeleton 1.5s ease-in-out infinite',
        shimmer: 'shimmer 2s infinite',
        'text-shimmer': 'text-shimmer 2s linear infinite',
        'xp-float': 'xp-float 1.6s ease-out forwards',
        'confetti-pop': 'confetti-pop 0.9s ease-out forwards',
      },

      keyframes: {
        'fade-in': {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        'slide-in': {
          '0%': { transform: 'translateX(-8px)', opacity: '0' },
          '100%': { transform: 'translateX(0)', opacity: '1' },
        },
        'slide-up': {
          '0%': { transform: 'translateY(8px)', opacity: '0' },
          '100%': { transform: 'translateY(0)', opacity: '1' },
        },
        'slide-in-right': {
          '0%': { transform: 'translateX(100%)' },
          '100%': { transform: 'translateX(0)' },
        },
        'slide-out-right': {
          '0%': { transform: 'translateX(0)' },
          '100%': { transform: 'translateX(100%)' },
        },
        'overlay-in': {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        'overlay-out': {
          '0%': { opacity: '1' },
          '100%': { opacity: '0' },
        },
        skeleton: {
          '0%, 100%': { opacity: '1' },
          '50%': { opacity: '0.5' },
        },
        // Text highlight sweep. The gradient is 200% wide and starts and ends on the base colour, so
        // moving it by one tile (200% of the offset) loops without a jump.
        'text-shimmer': {
          '0%': { backgroundPosition: '200% 0' },
          '100%': { backgroundPosition: '0% 0' },
        },
        shimmer: {
          '0%': { transform: 'translateX(-100%)' },
          '100%': { transform: 'translateX(100%)' },
        },
        'xp-float': {
          '0%': { transform: 'translateY(4px) scale(0.85)', opacity: '0' },
          '15%': { transform: 'translateY(-6px) scale(1.08)', opacity: '1' },
          '80%': { transform: 'translateY(-34px) scale(1)', opacity: '1' },
          '100%': { transform: 'translateY(-46px) scale(1)', opacity: '0' },
        },
        'confetti-pop': {
          '0%': { transform: 'translate(0, 0) rotate(0deg) scale(1)', opacity: '1' },
          '100%': {
            transform: 'translate(var(--confetti-x, 20px), var(--confetti-y, -40px)) rotate(180deg) scale(0.4)',
            opacity: '0',
          },
        },
      },

      height: {
        'screen-safe': '100dvh',
      },
    },
  },
  plugins: [],
};

export default config;
