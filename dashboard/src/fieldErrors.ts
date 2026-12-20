export type FieldError = [name: string, message: string | null];

/** Every invalid field gets its own message; focus goes to the first one. */
export function showFieldErrors(form: HTMLFormElement, checks: FieldError[]): boolean {
  form.querySelectorAll("[data-field-error]").forEach((node) => node.remove());
  form.querySelectorAll("input[aria-invalid]").forEach((input) => {
    input.removeAttribute("aria-invalid");
    input.removeAttribute("aria-describedby");
  });
  let first: HTMLInputElement | null = null;
  for (const [name, message] of checks) {
    const input = form.querySelector<HTMLInputElement>(`input[name="${name}"]`);
    if (message === null || input === null) continue;
    const error = document.createElement("p");
    error.className = "error";
    error.id = `account-${name}-error`;
    error.dataset["fieldError"] = name;
    error.textContent = message;
    const label = input.closest("label") ?? input;
    // The reveal button must stay right after its label.
    const next = label.nextElementSibling;
    (next?.matches("[data-reveal]") ? next : label).after(error);
    input.setAttribute("aria-invalid", "true");
    input.setAttribute("aria-describedby", error.id);
    first ??= input;
  }
  first?.focus();
  return first !== null;
}

export function existingEmailProblem(email: string): string | null {
  return /^[^@\s]+@[^@\s]+$/.test(email) && email.length <= 254 ? null : "Saisissez une adresse e-mail valide.";
}

export function emailProblem(email: string): string | null {
  return /^[^@\s]+@[^@\s.]+(\.[^@\s.]+)+$/.test(email) && email.length <= 254 ? null : "Saisissez une adresse e-mail valide.";
}
