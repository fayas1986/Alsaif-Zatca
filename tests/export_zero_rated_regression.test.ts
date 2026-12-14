import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { injectComplianceFields, validateHardenedCompliance } from '../server/src/utils/api-helpers.ts';
import { generateInvoiceXML } from '../server/src/services/xmlService.ts';
import { signInvoice } from '../server/src/services/sdkService.ts';

function runFullZatcaSdkValidation(signedXml: string, label: string) {
    const sdkDir = path.resolve(process.cwd(), 'server/zatca-sdk');
    const cfgPath = path.join(sdkDir, 'Configuration/config.json');
    const origCfg = fs.readFileSync(cfgPath, 'utf8');
    const tempDir = path.join(sdkDir, 'temp');
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
    const xmlFilename = `verify_${label}_${Date.now()}.xml`;
    const xmlFile = path.join(tempDir, xmlFilename);
    const relXmlFile = path.join('temp', xmlFilename);
    fs.writeFileSync(xmlFile, signedXml, 'utf8');

    try {
        const cfg = JSON.parse(origCfg);
        cfg.zatcaSchematron = path.join(sdkDir, 'Data/Rules/Schematrons/20210819_ZATCA_E-invoice_Validation_Rules.xsl');
        fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

        const javaBin = process.env.JAVA_EXE_PATH || 'java';
        const out = execFileSync(javaBin, ['-jar', path.join(sdkDir, 'zatca-sdk.jar'), '--globalVersion', '3.0.8', '-validate', '-invoice', relXmlFile], {
            cwd: sdkDir,
            env: { ...process.env, SDK_CONFIG: cfgPath },
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe']
        });

        const xsdPass = out.includes('[XSD] validation result : PASSED');
        const enPass = out.includes('[EN] validation result : PASSED');
        const ksaPass = out.includes('[KSA] validation result : PASSED');
        const globalPass = out.includes('GLOBAL VALIDATION RESULT = PASSED');
        const warnings = out.split('\n').filter(l => l.includes('WARNING') || l.includes('[WARN]') || l.includes('warning'));
        const errors = out.split('\n').filter(l => l.includes('[ERROR]') && !l.includes('MainApp'));

        console.log(`\n[${label}] ZATCA SDK 3-Stage Validation:`);
        console.log(`  - XSD:    ${xsdPass ? 'PASSED' : 'FAILED'}`);
        console.log(`  - EN:     ${enPass ? 'PASSED' : 'FAILED'}`);
        console.log(`  - KSA:    ${ksaPass ? 'PASSED' : 'FAILED'}`);
        console.log(`  - GLOBAL: ${globalPass ? 'PASSED' : 'FAILED'}`);
        if (warnings.length) console.log('  - Warnings:', warnings.join('\n    '));
        if (errors.length) console.log('  - Errors:', errors.join('\n    '));

        if (!xsdPass || !enPass || !ksaPass || !globalPass) {
            console.error(out);
            throw new Error(`ZATCA SDK validation failed for ${label}`);
        }
        return out;
    } finally {
        fs.writeFileSync(cfgPath, origCfg, 'utf8');
        try { fs.unlinkSync(xmlFile); } catch {}
    }
}

async function main() {
    const sdkDir = path.resolve(process.cwd(), 'server/zatca-sdk');
    const sdkPih = fs.readFileSync(path.join(sdkDir, 'Data/PIH/pih.txt'), 'utf8').trim();
    const certPem = fs.readFileSync(path.join(sdkDir, 'Data/Certificates/cert.pem'), 'utf8')
        .replace(/-----BEGIN CERTIFICATE-----/g, '')
        .replace(/-----END CERTIFICATE-----/g, '')
        .replace(/\s/g, '');
    const decryptedKey = fs.readFileSync(path.join(sdkDir, 'Data/Certificates/ec-secp256k1-priv-key.pem'), 'utf8');

    const supplier = {
        name: 'Sample Saudi Supplier LLC',
        registrationName: 'Sample Saudi Supplier LLC',
        vatNumber: '300000000000003',
        crNumber: '1010010000',
        address: {
            streetName: 'King Fahd Road',
            buildingNumber: '1234',
            cityName: 'RIYADH',
            postalZone: '12211',
            citySubdivisionName: 'Al Olaya Dist',
            countryCode: 'SA'
        }
    };

    // ── TEST 1: Bahrain Zero-Rated Export (sent as OOSP from D365, blank VAT) ──
    const bahrainPayload: any = {
        invoiceNumber: 'INV-EXP-000000026',
        invoiceSubtype: 'STANDARD',
        documentType: 'INVOICE',
        issueDate: '2026-11-22T00:00:00',
        supplyDate: '22.11.2026',
        currencyCode: 'SAR',
        address: {
            additionalNumber: '',
            buildingNumber: '',
            cityName: '',
            citySubdivisionName: '',
            countryCode: 'BHR',
            postalZone: 'n.a',
            streetName: 'BAHRAIN, n.a'
        },
        customer: {
            name: 'SAMPLE FOREIGN BUYER WLL',
            vatNumber: '',
            crNumber: '990018828200002',
            // Simulate api_v1.ts upstream fallback
            address: {
                streetName: 'Client Street',
                buildingNumber: '0000',
                cityName: 'Riyadh',
                postalZone: '00000',
                countryCode: 'SA'
            }
        },
        supplier,
        items: [
            { name: 'HONDA UNI160BSIV - 3998KSAAL', quantity: 1, unitPrice: 3014.00, discount: 0, taxCategory: 'OOSP', vatRate: 0, vatAmount: 0, subtotal: 3014.00, total: 3014.00 },
            { name: 'HONDA UNI160BSIV - 8996KSAAL', quantity: 1, unitPrice: 3048.00, discount: 0, taxCategory: 'OOSP', vatRate: 0, vatAmount: 0, subtotal: 3048.00, total: 3048.00 },
            { name: 'HONDA UNI160BSIV - 3381KSAAL', quantity: 1, unitPrice: 3014.00, discount: 0, taxCategory: 'OOSP', vatRate: 0, vatAmount: 0, subtotal: 3014.00, total: 3014.00 },
            { name: 'HONDA UNI160BSIV - 9441KSAAL', quantity: 1, unitPrice: 3057.00, discount: 0, taxCategory: 'OOSP', vatRate: 0, vatAmount: 0, subtotal: 3057.00, total: 3057.00 },
            { name: 'HONDA UNI160BSIV - 9375KSAAL', quantity: 1, unitPrice: 76897.00, discount: 0, taxCategory: 'OOSP', vatRate: 0, vatAmount: 0, subtotal: 76897.00, total: 76897.00 }
        ],
        totalAmount: 89030.00,
        vatAmount: 0.00
    };

    const injectedExport = injectComplianceFields(bahrainPayload, 'INVOICE');
    injectedExport.previousInvoiceHash = sdkPih;
    const valExport = validateHardenedCompliance(injectedExport);
    if (!valExport.isValid) {
        throw new Error('TEST 1 FAILED validation: ' + JSON.stringify(valExport.errors));
    }
    if (injectedExport.invoiceTypeCode !== '0100100') throw new Error(`Expected 0100100, got ${injectedExport.invoiceTypeCode}`);
    if (injectedExport.customer.address.countryCode !== 'BH') throw new Error(`Expected BH, got ${injectedExport.customer.address.countryCode}`);
    if (injectedExport.customer.crNumber !== '990018828200002') throw new Error(`Expected 990018828200002, got ${injectedExport.customer.crNumber}`);
    if (injectedExport.items[0].taxCategory !== 'Z') throw new Error(`Expected Z, got ${injectedExport.items[0].taxCategory}`);
    if (injectedExport.vatAmount !== 0 || injectedExport.totalAmount !== 89030) throw new Error(`Totals mismatch: total=${injectedExport.totalAmount}, vat=${injectedExport.vatAmount}`);

    const xmlExport = generateInvoiceXML(injectedExport);
    if (!xmlExport.includes('name="0100100"')) throw new Error('XML missing name="0100100"');
    if (!xmlExport.includes('<cbc:TaxExemptionReasonCode>VATEX-SA-32</cbc:TaxExemptionReasonCode>')) throw new Error('XML missing VATEX-SA-32');
    if (!xmlExport.includes('<cbc:TaxExemptionReason>Export of goods</cbc:TaxExemptionReason>')) throw new Error('XML missing Export of goods');
    if (!xmlExport.includes('<cbc:IdentificationCode>BH</cbc:IdentificationCode>')) throw new Error('XML missing country BH');
    if (!xmlExport.includes('<cbc:ID schemeID="OTH">990018828200002</cbc:ID>')) throw new Error('XML missing buyer ID 990018828200002');
    if (xmlExport.split('<cac:AccountingCustomerParty>')[1].split('</cac:AccountingCustomerParty>')[0].includes('PartyTaxScheme')) {
        throw new Error('Export XML must NOT include AccountingCustomerParty/PartyTaxScheme (BR-KSA-46)');
    }
    const signedExport = await signInvoice(xmlExport, certPem, decryptedKey, false);
    runFullZatcaSdkValidation(signedExport.signedXml, 'TEST1_BAHRAIN_EXPORT');
    console.log('✔ TEST 1 PASSED: INV-EXP-000000026 Bahrain Zero-Rated Export passed XSD + EN16931 + KSA Schematron');

    // ── TEST 1B: Bahrain payload when D365 omits address.countryCode (only streetName = "BAHRAIN, n.a") ──
    const bahrainNoCode = JSON.parse(JSON.stringify(bahrainPayload));
    bahrainNoCode.address.countryCode = '';
    const injectedExport2 = injectComplianceFields(bahrainNoCode, 'INVOICE');
    const valExport2 = validateHardenedCompliance(injectedExport2);
    if (!valExport2.isValid || injectedExport2.invoiceTypeCode !== '0100100' || injectedExport2.customer.address.countryCode !== 'BH') {
        throw new Error('TEST 1B FAILED: failed to detect Bahrain from streetName/buyer name');
    }
    console.log('✔ TEST 1B PASSED: Bahrain export detected even when countryCode is empty');

    // ── TEST 2: Domestic Saudi 15% B2B Invoice ──
    const domesticSa: any = {
        invoiceNumber: 'INV-DOM-000000032',
        invoiceSubtype: 'STANDARD',
        documentType: 'INVOICE',
        issueDate: '2026-11-30T00:00:00',
        supplyDate: '30.11.2026',
        currencyCode: 'SAR',
        address: { cityName: 'Dammam', countryCode: 'SAU', postalZone: '32247', streetName: 'الدمام،القادسية،راس تنورة' },
        customer: {
            name: 'SAMPLE SAUDI BUYER EST.',
            vatNumber: '311111111111113',
            address: { streetName: 'Client Street', buildingNumber: '0000', cityName: 'Riyadh', postalZone: '00000', countryCode: 'SA' }
        },
        supplier,
        items: [{ name: 'RECOVERY CHARGE', quantity: 1, unitPrice: 500, discount: 0, taxCategory: 'SRS', vatRate: 15, vatAmount: 75, total: 575 }],
        totalAmount: 575,
        vatAmount: 75
    };
    const injectedSa = injectComplianceFields(domesticSa, 'INVOICE');
    injectedSa.previousInvoiceHash = sdkPih;
    const valSa = validateHardenedCompliance(injectedSa);
    if (!valSa.isValid || injectedSa.invoiceTypeCode !== '0100000' || injectedSa.isExport) {
        throw new Error('TEST 2 FAILED: domestic SA invoice regressed');
    }
    const signedSa = await signInvoice(generateInvoiceXML(injectedSa), certPem, decryptedKey, false);
    runFullZatcaSdkValidation(signedSa.signedXml, 'TEST2_DOMESTIC_SA_15PCT');
    console.log('✔ TEST 2 PASSED: Domestic Saudi 15% B2B invoice passed XSD + EN16931 + KSA Schematron');

    // ── TEST 3: Domestic Cash Customer 15% SRS with accidental "UAE" in ERP address ──
    const domesticCashUae: any = {
        invoiceNumber: 'INV-CASH-000000013',
        invoiceSubtype: 'STANDARD',
        documentType: 'INVOICE',
        issueDate: '2026-11-29T00:00:00',
        supplyDate: '29.11.2026',
        currencyCode: 'SAR',
        address: { countryCode: 'UAE', postalZone: 'NA', streetName: 'Address for # 15677' },
        customer: {
            name: 'CASH CUSTOMER',
            vatNumber: 'Not Registred',
            address: { streetName: 'Client Street', buildingNumber: '0000', cityName: 'Riyadh', postalZone: '00000', countryCode: 'SA' }
        },
        supplier,
        items: [{ name: 'USED OIL SALES', quantity: 1, unitPrice: 547.83, discount: 0, taxCategory: 'SRS', vatRate: 15, vatAmount: 82.17, total: 630 }],
        totalAmount: 630,
        vatAmount: 82.17
    };
    const injectedCash = injectComplianceFields(domesticCashUae, 'INVOICE');
    injectedCash.previousInvoiceHash = sdkPih;
    const valCash = validateHardenedCompliance(injectedCash);
    if (!valCash.isValid || injectedCash.invoiceTypeCode !== '0100000' || injectedCash.isExport || injectedCash.customer.address.countryCode !== 'SA') {
        throw new Error('TEST 3 FAILED: domestic 15% cash customer with UAE master address was misclassified as export!');
    }
    const signedCash = await signInvoice(generateInvoiceXML(injectedCash), certPem, decryptedKey, false);
    runFullZatcaSdkValidation(signedCash.signedXml, 'TEST3_DOMESTIC_CASH_15PCT');
    console.log('✔ TEST 3 PASSED: Domestic 15% Cash Customer remains 0100000 S 15% and passed full ZATCA SDK validation');

    // ── TEST 4: Domestic Saudi 15% B2B with blank VAT MUST still be rejected ──
    const domesticMissingVat = JSON.parse(JSON.stringify(domesticSa));
    domesticMissingVat.customer.vatNumber = '';
    const injectedMissing = injectComplianceFields(domesticMissingVat, 'INVOICE');
    const valMissing = validateHardenedCompliance(injectedMissing);
    if (valMissing.isValid || !valMissing.errors.some(e => e.code === 'CUSTOMER_VAT_REQUIRED')) {
        throw new Error('TEST 4 FAILED: Domestic SA 15% B2B without VAT was NOT rejected!');
    }
    console.log('✔ TEST 4 PASSED: Domestic SA 15% B2B without VAT still rejected with CUSTOMER_VAT_REQUIRED');

    console.log('\n=================================================');
    console.log('ALL EXPORT + DOMESTIC ZATCA SDK TESTS PASSED!');
    console.log('=================================================');
}

main().catch(err => {
    console.error('TEST SUITE FAILED:', err);
    process.exit(1);
});
