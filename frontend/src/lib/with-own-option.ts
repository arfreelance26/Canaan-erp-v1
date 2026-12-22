/** A driver / truck picker's options, plus the record's own driver or truck
 *  when the list doesn't have it (not handed to the form, or the driver /
 *  truck was removed since). Without it the picker shows the bare ID
 *  ("CGI-D046", "CGI-T0011") instead of the name or reg no. */
export function withTripOwn<T extends { value: string; label: string }>(
  options: T[],
  ownValue: string | null | undefined,
  ownLabel: string | null | undefined,
): (T | { value: string; label: string })[] {
  if (!ownValue || options.some((o) => o.value === ownValue)) return options;
  return [...options, { value: ownValue, label: ownLabel || ownValue }];
}
