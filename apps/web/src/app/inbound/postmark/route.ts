import { forward } from "@/lib/forward";

// Postmark's inbound webhook: payment emails forwarded to a business's pay-<token>@ address.
// Its basic auth (postmark:<secret>) goes on to the API, which checks it.
export async function POST(req: Request) {
  return forward(req, "/inbound/postmark");
}
