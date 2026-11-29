import Link from "next/link";

export default async function Forbidden({ searchParams }: { searchParams: Promise<{ need?: string }> }) {
  const { need } = await searchParams;
  return (
    <main className="grid min-h-screen place-items-center p-6">
      <div className="max-w-md rounded-lg border border-line bg-surface p-6 text-center">
        <h1 className="text-lg font-semibold text-navy">Access restricted</h1>
        <p className="mt-2 text-sm text-muted">
          Your current role does not include access to this page{need ? <> (<code>{need}</code>)</> : null}. If you hold another role,
          switch roles from the top bar.
        </p>
        <Link href="/" className="mt-4 inline-block text-sm text-brand hover:underline">Go to my workspace</Link>
      </div>
    </main>
  );
}
