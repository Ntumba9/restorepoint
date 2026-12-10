# TLS test fixtures

`self-signed-cert.txt` and `self-signed-key.txt` are a throwaway self-signed
certificate and its key, generated for `target-tls.unit.test.ts` only. The test
starts a TLS server with them and asserts that `sslMode=verify-full` refuses the
handshake until the certificate is configured as the CA.

They are test data, not a credential: nothing in the platform trusts them, they
expire in ten years, and the private key never leaves this directory. The `.txt`
suffix keeps them out of the repository's `*.key` and `*.pem` ignore rules, which
exist to stop real key material being committed by accident.
