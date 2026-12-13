/**
 * A short code or number someone copies to, or compares with, another screen:
 * large, evenly spaced, one line. `label` says what it is.
 */
export function Code({ label, value }: { label: string; value: string }) {
  return (
    <div className="nova-code" role="group" aria-label={label}>
      <span className="nova-code-label">{label}</span>
      <span className="nova-code-value">{value}</span>
    </div>
  );
}
