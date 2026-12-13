const strokes = {
  archive: "M4 7h16v13H4z M3 4h18v3H3z M10 11h4",
  settings:
    "M9.8 3.5h4.4l.5 2.1 1.8 1 2.1-.6 2.2 3.9-1.6 1.5v2l1.6 1.5-2.2 3.9-2.1-.6-1.8 1-.5 2.1H9.8l-.5-2.1-1.8-1-2.1.6-2.2-3.9 1.6-1.5v-2L3.2 9.9 5.4 6l2.1.6 1.8-1z",
  eye: "M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12z",
  "eye-off":
    "M3 3l18 18 M6.2 7.3C3.5 9.1 2 12 2 12s3.6 6 10 6c1.7 0 3.2-.4 4.5-1.1 M10 6.2c.7-.1 1.3-.2 2-.2 6.4 0 10 6 10 6s-.7 1.2-2 2.5",
  list: "M8 6h12M8 12h12M8 18h12M4 6h.1M4 12h.1M4 18h.1",
  check: "m5 12 4 4L19 6",
  back: "M19 12H5m7-7-7 7 7 7",
  alert:
    "M10.3 4.8 2.7 18a1.1 1.1 0 0 0 .9 1.6h16.8a1.1 1.1 0 0 0 .9-1.6L13.7 4.8a2 2 0 0 0-3.4 0zM12 9v4m0 3h.01",
  video: "M3.5 6h12v12h-12z M15.5 10l5-3v10l-5-3",
};

export function WizardIcon({ name, size = 16 }: { name: keyof typeof strokes; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={strokes[name]} />
      {name === "settings" && <circle cx="12" cy="12.5" r="3" />}
      {name === "eye" && <circle cx="12" cy="12" r="2.75" />}
    </svg>
  );
}
