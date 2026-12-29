"use client";

import { useActionState } from "react";
import { Button, Field, Input, Select } from "@/components/ui";
import type { FormState } from "@/lib/form";
import { addSender, saveCloseSettings, verifySender } from "./actions";

const Note = ({ state }: { state: FormState }) =>
  state?.message ? <span role={state.ok ? "status" : "alert"} className={state.ok ? "text-sm font-semibold text-pos" : "text-sm font-semibold text-late"}>{state.message}</span> : null;

export function AddSenderForm() {
  const [state, action, pending] = useActionState<FormState, FormData>(addSender, undefined);
  return (
    <form action={action} className="flex flex-wrap items-end gap-3" noValidate>
      <Field label="Address that will forward payment emails" error={state?.errors?.email} className="min-w-[240px] flex-1">
        <Input name="email" type="email" autoComplete="email" defaultValue={state?.ok ? "" : state?.values?.email ?? ""} placeholder="you@gmail.com" />
      </Field>
      <Button type="submit" variant="dark" disabled={pending}>{pending ? "Adding…" : "Add"}</Button>
      <div className="basis-full"><Note state={state} /></div>
    </form>
  );
}

export function VerifySenderForm({ email }: { email: string }) {
  const [state, action, pending] = useActionState<FormState, FormData>(verifySender, undefined);
  return (
    <form action={action} className="flex flex-wrap items-end gap-3" noValidate>
      <input type="hidden" name="email" value={email} />
      <Field label={`Code sent to ${email}`} error={state?.errors?.code} className="w-[200px]">
        <Input name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="123456" />
      </Field>
      <Button type="submit" variant="secondary" disabled={pending}>{pending ? "Checking…" : "Verify"}</Button>
      {state?.message && !state.ok && <span role="alert" className="basis-full text-sm font-semibold text-late">{state.message}</span>}
    </form>
  );
}

export function CloseSettingsForm({ zones, timeZone, closeDay, accountantEmail, owner }: { zones: string[]; timeZone: string | null; closeDay: number; accountantEmail: string | null; owner: boolean }) {
  const [state, action, pending] = useActionState<FormState, FormData>(saveCloseSettings, undefined);
  return (
    <form action={action} className="flex flex-col gap-4" noValidate>
      <div className="flex flex-wrap gap-4">
        <Field label="Time zone" error={state?.errors?.timeZone} className="min-w-[220px] flex-1">
          <Select name="timeZone" defaultValue={state?.values?.timeZone ?? timeZone ?? ""} disabled={!owner}>
            {!timeZone && <option value="">Pick your time zone</option>}
            {zones.map((z) => <option key={z} value={z}>{z.replace(/_/g, " ")}</option>)}
          </Select>
        </Field>
        <Field label="Close day" hint="Last month closes on this day, at 6 am" error={state?.errors?.closeDay} className="w-[200px]">
          <Select name="closeDay" defaultValue={state?.values?.closeDay ?? String(closeDay)} disabled={!owner}>
            {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => <option key={d} value={d}>{d === 1 ? "1st of the month" : `Day ${d}`}</option>)}
          </Select>
        </Field>
      </div>
      <Field label="Your accountant's email (optional)" hint="Gets a copy of each month's summary, once that's built" error={state?.errors?.accountantEmail}>
        <Input name="accountantEmail" type="email" defaultValue={state?.values?.accountantEmail ?? accountantEmail ?? ""} disabled={!owner} />
      </Field>
      <label className="flex items-start gap-3 rounded-2xl border border-line px-4 py-3 opacity-60">
        <input type="checkbox" disabled className="mt-1 size-5 shrink-0" />
        <span className="flex flex-col"><span className="text-[15px] font-semibold">Close automatically</span><span className="text-sm text-ink2">Coming later. For now every match waits for you to approve it.</span></span>
      </label>
      {owner && (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" variant="dark" disabled={pending}>{pending ? "Saving…" : "Save"}</Button>
          <Note state={state} />
        </div>
      )}
    </form>
  );
}
