import { NextRequest, NextResponse } from "next/server";
import { qstashReceiver, verifyQStashSignature } from "@/server/qstash";
import { logError } from "@/lib/logger";
import { repairFiles } from "@/server/repair-files";

export const maxDuration = 300;

/**
 * Called hourly by a QStash schedule, which has to be created once per
 * environment in the Upstash console: POST to this URL, cron `0 * * * *`, no
 * body, 0 retries (the next hour is the retry).
 */
export async function POST(req: NextRequest) {
  try {
    if (!qstashReceiver) {
      return NextResponse.json(
        { error: "QStash is not configured" },
        { status: 503 },
      );
    }

    const signature = req.headers.get("Upstash-Signature");
    if (!signature) {
      return NextResponse.json({ error: "Missing signature" }, { status: 401 });
    }

    const requestUrl = new URL(req.url);
    requestUrl.search = "";
    const isValid = await verifyQStashSignature(
      signature,
      await req.text(),
      requestUrl.toString(),
    );
    if (!isValid) {
      logError(
        new Error("Invalid QStash signature"),
        "File repair job rejected",
      );
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }

    return NextResponse.json(await repairFiles());
  } catch (error) {
    logError(error, "File repair job failed");
    return NextResponse.json(
      { error: "Internal processing error" },
      { status: 500 },
    );
  }
}
