// Captured from the same node --test suite. The hostname and source path are anonymized.
export const node24 = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
	<testsuite name="order" time="0.001718" disabled="0" errors="0" tests="2" failures="0" skipped="1" hostname="example">
		<testcase name="balance-after=2" time="0.000595" classname="test" file="balance.test.mjs"/>
		<testcase name="never=1" time="0.000112" classname="test" file="balance.test.mjs">
			<skipped type="skipped" message="true"/>
		</testcase>
	</testsuite>
	<!-- tests 3 -->
	<!-- suites 0 -->
	<!-- pass 2 -->
	<!-- fail 0 -->
	<!-- cancelled 0 -->
	<!-- skipped 1 -->
	<!-- todo 0 -->
	<!-- duration_ms 84.4857 -->
</testsuites>
`;

export const node26 = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
	<testsuite name="order" time="0.001840" disabled="0" errors="0" tests="2" failures="0" skipped="1" timestamp="2026-12-29T16:40:29.324Z" hostname="example">
		<testcase name="balance-after=2" time="0.000399" classname="order" file="balance.test.mjs"/>
		<testcase name="never=1" time="0.000079" classname="order" file="balance.test.mjs">
			<skipped type="skipped" message="true"/>
		</testcase>
	</testsuite>
	<!-- tests 3 -->
	<!-- suites 0 -->
	<!-- pass 2 -->
	<!-- fail 0 -->
	<!-- cancelled 0 -->
	<!-- skipped 1 -->
	<!-- todo 0 -->
	<!-- duration_ms 78.319856 -->
</testsuites>
`;
