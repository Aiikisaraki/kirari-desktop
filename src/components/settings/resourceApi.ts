type Entry = { id: string; key: string; title: string; kind: string; version: string; sourceVersion: string | null; modified: boolean; enabled: boolean; requires: string[]; summary?: string };
type Library = { revision: string; rows: Entry[]; text?: string };
export async function resourceAction(input: Record<string, unknown>): Promise<Library> {
    return (window as unknown as { extApi: { resources(input: unknown): Promise<Library> } }).extApi.resources(input);
}
