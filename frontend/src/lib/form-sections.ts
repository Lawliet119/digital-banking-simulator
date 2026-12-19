interface Sectioned {
  key: string;
  section?: string;
  requiredIf?: unknown;
}

/**
 * The shown fields of a form under their headings; a field without one goes under `title`. A heading whose
 * conditional fields are all hidden is not shown at all: its optional fields belong to the same question.
 */
export function formSections<T extends Sectioned>(
  fields: T[],
  shown: T[],
  title: string,
): { title: string; fields: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const field of shown) {
    const name = field.section ?? title;
    groups.set(name, [...(groups.get(name) ?? []), field]);
  }
  return [...groups]
    .filter(([name]) => {
      const asked = fields.filter(field => field.section === name && field.requiredIf);
      return asked.length === 0 || asked.some(field => shown.includes(field));
    })
    .map(([name, list]) => ({ title: name, fields: list }));
}
