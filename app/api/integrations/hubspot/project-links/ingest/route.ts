import { hubspotEndpoint } from "../../_operations";

/** Takes one HubSpot Project into the ledger by its ID. Reads HubSpot once; never writes it. */
export async function POST(request:Request) {
  return hubspotEndpoint(request,"ingest");
}
