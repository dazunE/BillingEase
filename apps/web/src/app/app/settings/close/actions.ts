"use server";

import { close } from "@billingease/contracts";
import { revalidatePath } from "next/cache";
import { call } from "@/lib/api";
import { blankToNull, failed, formValues, type FormState } from "@/lib/form";

const PATH = "/app/settings/close";

export async function makeAddress() {
  await call(close.newInboundAddress, { body: {} });
  revalidatePath(PATH);
}

export async function addSender(_: FormState, fd: FormData): Promise<FormState> {
  const v = formValues(fd);
  try {
    const s = await call(close.addSender, { body: { email: v.email ?? "" } });
    revalidatePath(PATH);
    const email = (v.email ?? "").trim().toLowerCase();
    return { ok: true, message: s.verifiedSenders.includes(email) ? `${email} is verified.` : `We've emailed a code to ${email}. Enter it below.` };
  } catch (err) {
    return failed(err, v);
  }
}

export async function verifySender(_: FormState, fd: FormData): Promise<FormState> {
  const v = formValues(fd);
  try {
    await call(close.verifySender, { body: { email: v.email ?? "", code: v.code ?? "" } });
    revalidatePath(PATH);
    return { ok: true };
  } catch (err) {
    return failed(err, v);
  }
}

export async function removeSender(fd: FormData) {
  await call(close.removeSender, { body: { email: String(fd.get("email")) } });
  revalidatePath(PATH);
}

export async function saveCloseSettings(_: FormState, fd: FormData): Promise<FormState> {
  const v = formValues(fd);
  try {
    await call(close.updateSettings, { body: { timeZone: v.timeZone, closeDay: Number(v.closeDay), accountantEmail: blankToNull(v.accountantEmail) } });
    revalidatePath(PATH);
    return { ok: true, message: "Saved." };
  } catch (err) {
    return failed(err, v);
  }
}
