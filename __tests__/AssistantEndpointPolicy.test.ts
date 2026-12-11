import {
    isPrivateOrLocalHost,
    parseAssistantConnectionInput,
    validateAssistantServerUrl,
} from '../src/utils/assistantEndpointPolicy';

describe('assistantEndpointPolicy', () => {
    describe('isPrivateOrLocalHost', () => {
        it.each([
            'localhost',
            'LOCALHOST',
            'localhost.',
            'app.localhost',
            'sub.app.localhost',
            '127.0.0.1',
            '127.0.0.0',
            '127.255.255.255',
            '10.0.0.1',
            '10.255.255.255',
            '172.16.0.1',
            '172.31.255.255',
            '192.168.0.1',
            '192.168.255.255',
            '100.64.0.1',
            '100.100.100.100',
            '100.127.255.254',
            'mac-mini.local',
            'home.lan.local',
            'nas.local.',
            '::1',
            '[::1]',
            '0:0:0:0:0:0:0:1',
            'fc00::1',
            'fd00::1',
            'fd7a:115c:a1e0::1',
            '[fd7a:115c:a1e0::1]',
            'fe80::1',
            'febf::1',
            '::ffff:127.0.0.1',
            '::ffff:192.168.1.10',
            '::ffff:c0a8:10a',
            '::ffff:10.0.0.1',
            '::ffff:100.64.0.1',
        ])('allows private or local host %s', host => {
            expect(isPrivateOrLocalHost(host)).toBe(true);
        });

        it.each([
            '',
            '   ',
            '0.0.0.0',
            '192.0.2.1',
            '8.8.8.8',
            '9.255.255.255',
            '11.0.0.1',
            '172.15.255.255',
            '172.32.0.1',
            '192.167.1.1',
            '192.169.1.1',
            '100.63.255.255',
            '100.128.0.0',
            '0177.0.0.1',
            '127.0.0.01',
            'agent.example.com',
            'localhost.example.com',
            'local',
            '.local',
            '..local',
            '-bad.local',
            'foo.local.example.com',
            '192.168.1.1.nip.io',
            '::',
            '[::]',
            '2001:db8::1',
            'fec0::1',
            'ff02::1',
            '::ffff:8.8.8.8',
            '::ffff:192.0.2.1',
            '::ffff:0.0.0.0',
            'fe80::1%eth0',
            '1:2:3:4:5:6:7::8',
            '[127.0.0.1]',
            'localhost..',
        ])('rejects public or invalid host %s', host => {
            expect(isPrivateOrLocalHost(host)).toBe(false);
        });
    });

    describe('validateAssistantServerUrl', () => {
        it.each([
            ['https://agent.example.com', 'https://agent.example.com', 'wss://agent.example.com', 'https://agent.example.com', false],
            ['  https://agent.example.com\n', 'https://agent.example.com', 'wss://agent.example.com', 'https://agent.example.com', false],
            ['HTTPS://Agent.Example.COM:8443/gateway/', 'https://agent.example.com:8443/gateway', 'wss://agent.example.com:8443/gateway', 'https://agent.example.com:8443/gateway', false],
            ['wss://agent.example.com:8443/ws/', 'https://agent.example.com:8443/ws', 'wss://agent.example.com:8443/ws', 'wss://agent.example.com:8443/ws', false],
            ['http://localhost:1999/', 'http://localhost:1999', 'ws://localhost:1999', 'http://localhost:1999', true],
            ['ws://127.0.0.1:1999/base', 'http://127.0.0.1:1999/base', 'ws://127.0.0.1:1999/base', 'ws://127.0.0.1:1999/base', true],
            ['http://192.168.1.10:1999', 'http://192.168.1.10:1999', 'ws://192.168.1.10:1999', 'http://192.168.1.10:1999', true],
            ['http://100.64.0.5:1999', 'http://100.64.0.5:1999', 'ws://100.64.0.5:1999', 'http://100.64.0.5:1999', true],
            ['ws://[fd7a:115c:a1e0::1]:1999', 'http://[fd7a:115c:a1e0::1]:1999', 'ws://[fd7a:115c:a1e0::1]:1999', 'ws://[fd7a:115c:a1e0::1]:1999', true],
            ['http://[::1]:1999', 'http://[::1]:1999', 'ws://[::1]:1999', 'http://[::1]:1999', true],
            ['http://mac-mini.local:1999', 'http://mac-mini.local:1999', 'ws://mac-mini.local:1999', 'http://mac-mini.local:1999', true],
            ['http://[::ffff:192.168.1.10]:1999', 'http://[::ffff:c0a8:10a]:1999', 'ws://[::ffff:c0a8:10a]:1999', 'http://[::ffff:c0a8:10a]:1999', true],
        ])('accepts %s', (input, httpUrl, wsUrl, normalizedUrl, isPrivateOrLocal) => {
            expect(validateAssistantServerUrl(input)).toEqual({
                ok: true,
                httpUrl,
                wsUrl,
                normalizedUrl,
                isPrivateOrLocal,
            });
        });

        it.each([
            'http://agent.example.com',
            'ws://agent.example.com:8080/ws',
            'http://192.0.2.1:1999',
            'ws://192.0.2.1/base',
            'http://0.0.0.0:1999',
            'http://[::]:1999',
            'http://[2001:db8::1]:1999',
            'http://localhost.example.com',
            'http://192.168.1.1.nip.io',
            'http://[::ffff:8.8.8.8]:1999',
            'http://100.63.255.1:1999',
            'http://100.128.0.1:1999',
            'http://172.15.0.1:1999',
            'http://172.32.0.1:1999',
        ])('rejects insecure public URL %s', input => {
            expect(validateAssistantServerUrl(input)).toEqual({
                ok: false,
                reason: 'insecure_public_url',
            });
        });

        it('rejects private plain HTTP when allowPrivateHttp is false', () => {
            expect(validateAssistantServerUrl('http://192.168.1.10:1999', { allowPrivateHttp: false })).toEqual({
                ok: false,
                reason: 'https_required',
            });
            expect(validateAssistantServerUrl('https://192.168.1.10:1999', { allowPrivateHttp: false })).toMatchObject({
                ok: true,
                httpUrl: 'https://192.168.1.10:1999',
                isPrivateOrLocal: true,
            });
        });

        it('applies https default for bare public inputs and http default for bare private inputs', () => {
            expect(validateAssistantServerUrl('agent.example.com', { allowDefaultScheme: true })).toEqual({
                ok: true,
                httpUrl: 'https://agent.example.com',
                wsUrl: 'wss://agent.example.com',
                normalizedUrl: 'https://agent.example.com',
                isPrivateOrLocal: false,
            });
            expect(validateAssistantServerUrl('agent.example.com:8443/gateway/', { allowDefaultScheme: true })).toEqual({
                ok: true,
                httpUrl: 'https://agent.example.com:8443/gateway',
                wsUrl: 'wss://agent.example.com:8443/gateway',
                normalizedUrl: 'https://agent.example.com:8443/gateway',
                isPrivateOrLocal: false,
            });
            expect(validateAssistantServerUrl('192.0.2.1:8443', { allowDefaultScheme: true })).toEqual({
                ok: true,
                httpUrl: 'https://192.0.2.1:8443',
                wsUrl: 'wss://192.0.2.1:8443',
                normalizedUrl: 'https://192.0.2.1:8443',
                isPrivateOrLocal: false,
            });
            expect(validateAssistantServerUrl('[2001:db8::1]:8443', { allowDefaultScheme: true })).toEqual({
                ok: true,
                httpUrl: 'https://[2001:db8::1]:8443',
                wsUrl: 'wss://[2001:db8::1]:8443',
                normalizedUrl: 'https://[2001:db8::1]:8443',
                isPrivateOrLocal: false,
            });
            expect(validateAssistantServerUrl('localhost:1999', { allowDefaultScheme: true })).toEqual({
                ok: true,
                httpUrl: 'http://localhost:1999',
                wsUrl: 'ws://localhost:1999',
                normalizedUrl: 'http://localhost:1999',
                isPrivateOrLocal: true,
            });
            expect(validateAssistantServerUrl('192.168.1.10:443', { allowDefaultScheme: true })).toEqual({
                ok: true,
                httpUrl: 'http://192.168.1.10:443',
                wsUrl: 'ws://192.168.1.10:443',
                normalizedUrl: 'http://192.168.1.10:443',
                isPrivateOrLocal: true,
            });
            expect(validateAssistantServerUrl('100.80.1.2:1999', { allowDefaultScheme: true })).toEqual({
                ok: true,
                httpUrl: 'http://100.80.1.2:1999',
                wsUrl: 'ws://100.80.1.2:1999',
                normalizedUrl: 'http://100.80.1.2:1999',
                isPrivateOrLocal: true,
            });
            expect(validateAssistantServerUrl('[::1]:1999', { allowDefaultScheme: true })).toEqual({
                ok: true,
                httpUrl: 'http://[::1]:1999',
                wsUrl: 'ws://[::1]:1999',
                normalizedUrl: 'http://[::1]:1999',
                isPrivateOrLocal: true,
            });
            expect(validateAssistantServerUrl('mac.local:1999', { allowDefaultScheme: true })).toEqual({
                ok: true,
                httpUrl: 'http://mac.local:1999',
                wsUrl: 'ws://mac.local:1999',
                normalizedUrl: 'http://mac.local:1999',
                isPrivateOrLocal: true,
            });
            expect(validateAssistantServerUrl('hello', { allowDefaultScheme: true })).toEqual({
                ok: false,
                reason: 'invalid_url',
            });
            expect(validateAssistantServerUrl('agent.example.com', { allowDefaultScheme: false })).toEqual({
                ok: false,
                reason: 'invalid_url',
            });
        });

        it.each([
            '',
            '   ',
            'ftp://example.com',
            'javascript' + ':alert(1)',
            'http:example.com',
            'https://user:pass@example.com',
            'https://@example.com',
            'https:///example.com',
            '//example.com',
            'https://example.com?x=1',
            'https://example.com#hash',
            'https://example.com\\path',
            'https://a..b.com',
            'https://example.com:0',
            'https://example.com/a b',
            'https://example.com/a\nb',
            'https://example.com\x00',
        ])('rejects invalid URL %s', input => {
            expect(validateAssistantServerUrl(input, { allowDefaultScheme: true })).toEqual({
                ok: false,
                reason: 'invalid_url',
            });
        });
    });

    describe('parseAssistantConnectionInput', () => {
        it('parses valid public and private quick-connect links', () => {
            expect(parseAssistantConnectionInput('https://agent.example.com:8443/gw/?token=tok123#done')).toEqual({
                url: 'https://agent.example.com:8443/gw',
                token: 'tok123',
            });
            expect(parseAssistantConnectionInput('http://192.168.1.10:1999?token=tok123')).toEqual({
                url: 'http://192.168.1.10:1999',
                token: 'tok123',
            });
            expect(parseAssistantConnectionInput('192.168.1.10:443?token=tok123')).toEqual({
                url: 'http://192.168.1.10:443',
                token: 'tok123',
            });
            expect(parseAssistantConnectionInput('agent.example.com?token=tok123')).toEqual({
                url: 'https://agent.example.com',
                token: 'tok123',
            });
            expect(parseAssistantConnectionInput('wss://agent.example.com/ws/?token=tok123')).toEqual({
                url: 'wss://agent.example.com/ws',
                token: 'tok123',
            });
        });

        it('rejects insecure public quick-connect links without returning credentials', () => {
            expect(parseAssistantConnectionInput('http://agent.example.com?token=tok123')).toEqual({
                url: '',
                token: '',
                error: 'insecure_public_url',
            });
            expect(parseAssistantConnectionInput('ws://192.0.2.1:1999?token=tok123')).toEqual({
                url: '',
                token: '',
                error: 'insecure_public_url',
            });
        });

        it('rejects malformed clipboard text', () => {
            for (const input of ['', 'random text', 'ftp://example.com?token=tok123', 'https://user@example.com?token=tok123', 'javascript' + ':alert(1)']) {
                expect(parseAssistantConnectionInput(input)).toEqual({
                    url: '',
                    token: '',
                    error: 'invalid_url',
                });
            }
        });
    });
});
