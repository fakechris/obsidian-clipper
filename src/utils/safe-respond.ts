// Calling sendResponse after the message channel closed throws
// "This function should be called during a message". That exception is
// uncaught inside the service worker and takes it down — after which every
// other extension feature fails with "Could not establish connection.
// Receiving end does not exist.". This helper makes the response a no-op
// instead of a crash.

export function makeSafeResponder(
	sendResponse: (response?: any) => void
): (response?: any) => void {
	return (response?: any) => {
		try {
			sendResponse(response);
		} catch {
			// The sender is gone — there is nobody left to answer.
		}
	};
}
