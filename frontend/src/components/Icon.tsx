const PATHS = {
  home: 'M3 10.5L12 3l9 7.5M5 9.5V20a1 1 0 001 1h4.5v-5.5h3V21H18a1 1 0 001-1V9.5',
  // workflow, check-square and rocket are from lucide v0.563.0 (ISC), the set Funflow uses.
  workflow:
    'M5 3h4a2 2 0 012 2v4a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2zM7 11v4a2 2 0 002 2h4M15 13h4a2 2 0 012 2v4a2 2 0 01-2 2h-4a2 2 0 01-2-2v-4a2 2 0 012-2z',
  'check-square':
    'M21 10.656V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12.344M9 11l3 3L22 4',
  rocket:
    'M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09zM12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2zM9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5',
  play: 'M8 5.5v13l10.5-6.5L8 5.5z',
  send: 'M21 3L10 14M21 3l-6.5 18-3.8-7.7L3 9.5 21 3z',
  bell: 'M18 8a6 6 0 10-12 0c0 6.5-2.5 8.5-2.5 8.5h17S18 14.5 18 8zM13.7 20.5a2 2 0 01-3.4 0',
  search: 'M11 4.5a6.5 6.5 0 100 13 6.5 6.5 0 000-13zM20 20l-4.2-4.2',
  plus: 'M12 5v14M5 12h14',
  in: 'M17 7L7 17M7 9v8h8',
  out: 'M7 17L17 7M9 7h8v8',
  flag: 'M5 21V4m0 0h12.5l-2 4.5 2 4.5H5',
  lock: 'M6 11h12a1.5 1.5 0 011.5 1.5v7A1.5 1.5 0 0118 21H6a1.5 1.5 0 01-1.5-1.5v-7A1.5 1.5 0 016 11zM8.5 11V7.5a3.5 3.5 0 017 0V11',
  shield:
    'M12 3l7.5 3v5.5c0 4.8-3.2 7.8-7.5 9.5-4.3-1.7-7.5-4.7-7.5-9.5V6L12 3zm-2.5 9l1.8 1.8 3.7-3.8',
  list: 'M8 6.5h12M8 12h12M8 17.5h12M4 6.5h.01M4 12h.01M4 17.5h.01',
  sliders: 'M4 6h16M4 12h16M4 18h16M15.5 4v4M8.5 10v4M16.5 16v4',
  check: 'M19.5 6.5L9.5 17l-5-4.5',
  scale:
    'M12 3v18M8 21h8M5 7h14M6 7l-2.5 6.5a3.5 3.5 0 005 0L6 7zm12 0l-2.5 6.5a3.5 3.5 0 005 0L18 7z',
  arrow: 'M5 12h14M13.5 6.5L19 12l-5.5 5.5',
  'chevron-left': 'M14.5 6l-6 6 6 6',
  'chevron-right': 'M9.5 6l6 6-6 6',
  wallet:
    'M3.5 7.5A2 2 0 015.5 5.5H18v3M3.5 7.5V18a2 2 0 002 2H19a1.5 1.5 0 001.5-1.5v-8A1.5 1.5 0 0019 9H5.5a2 2 0 01-2-1.5zM16.5 14.5h.01',
  piggy:
    'M19 11c0-3.2-3-5.8-6.8-5.8S5.5 7.8 5.5 11c0 1.7.9 3.3 2.3 4.3V19h2.8v-1.6h3V19h2.8v-3.4A5.4 5.4 0 0019 11zM15.5 10h.01M3.5 10c.8.4 1.5 1 2 1.8',
  copy: 'M9.5 9.5h10v10h-10zM5.5 14.5h-1v-10h10v1',
  user: 'M12 11.5a3.75 3.75 0 100-7.5 3.75 3.75 0 000 7.5zM4.5 20.5a7.5 7.5 0 0115 0',
  heart:
    'M20.4 5.2a5.2 5.2 0 00-7.4 0L12 6.2l-1-1a5.2 5.2 0 00-7.4 7.4l1 1L12 20.8l7.4-7.2 1-1a5.2 5.2 0 000-7.4z',
  cpu: 'M9 3.5v2.5M15 3.5v2.5M9 18v2.5M15 18v2.5M3.5 9h2.5M3.5 15h2.5M18 9h2.5M18 15h2.5M7 6h10a1 1 0 011 1v10a1 1 0 01-1 1H7a1 1 0 01-1-1V7a1 1 0 011-1zm3 4h4v4h-4z',
  network:
    'M12 6.5a2 2 0 100-4 2 2 0 000 4zM5.5 20.5a2 2 0 100-4 2 2 0 000 4zM18.5 20.5a2 2 0 100-4 2 2 0 000 4zM12 6.5v5.5m0 0l-5.2 4.8M12 12l5.2 4.8',
} as const;

export type IconName = keyof typeof PATHS;

/** Minimalist 24px vector line icon with balanced optical stroke weight. */
export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
