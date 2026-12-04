// Header policy of the test-only browser adapter. Kept separate for native redirect regression checks.
export function attachFixtureTabProof(url,method,headers,proofs){
 // Match server-auth's existing native-link GET policy. File navigation uses its session cookie;
 // automatically adding an app-only header makes fetch forward it to storage after the redirect.
 const nativeFileGet=String(method).toUpperCase()==='GET'&&(['/api/files','/api/request-documents'].includes(url.pathname)||(url.pathname==='/api/production-workspace'&&url.searchParams.has('file')));
 if(nativeFileGet)return;
 if(!headers.has('x-lifewood-tab')&&headers.has('cookie')&&proofs.has(headers.get('cookie')))headers.set('x-lifewood-tab',proofs.get(headers.get('cookie')));
}
