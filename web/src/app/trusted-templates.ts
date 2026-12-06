/**
 * Solid's compiled templates under Trusted Types.
 *
 * The production policy has `require-trusted-types-for 'script'`, which makes
 * `innerHTML` a Trusted Types sink. Solid builds each JSX template once by
 * assigning its compiler-made, static HTML to a `<template>` element's
 * `innerHTML`, so in an enforcing browser (Chromium) a plain string throws and
 * the app never renders. `main.tsx` hands this named policy to Solid
 * (`setTrustedTypesPolicy`) before the first render: only Solid holds it, and
 * only its template strings reach it. No `default` policy, so every other HTML
 * sink stays closed.
 *
 * The content policy lists the name (`tooling/hosting-headers.ts`).
 */

export const TEMPLATE_POLICY_NAME = "inline-template"

export type TemplatePolicy = { createHTML(html: string): unknown }

export type TemplatePolicyFactory = {
  createPolicy(name: string, rules: { createHTML(html: string): string }): TemplatePolicy
}

/** The policy, or `undefined` where the browser has no Trusted Types (Solid then uses plain strings). */
export const templatePolicy = (trustedTypes: TemplatePolicyFactory | undefined): TemplatePolicy | undefined =>
  trustedTypes?.createPolicy(TEMPLATE_POLICY_NAME, { createHTML: (html) => html })
