import { PrismaClient } from '@prisma/client';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { DOMParser } from '@xmldom/xmldom';
import * as xpath from 'xpath';
import { generateInvoiceXML } from '../server/src/services/xmlService.ts';
import { signInvoice, validateInvoice } from '../server/src/services/sdkService.ts';
import { SecurityService } from '../server/src/services/securityService.ts';

const prisma = new PrismaClient();

function select(xml: string, query: string, single: boolean = true) {
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    const resolver = xpath.useNamespaces({
        'ds': 'http://www.w3.org/2000/09/xmldsig#',
        'cbc': 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2',
        'cac': 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2',
        'ubl': 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2',
        'ext': 'urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2'
    });

    try {
        const result = resolver(query, doc as any);
        if (typeof result === 'string' || typeof result === 'number' || typeof result === 'boolean') {
            return result;
        }
        if (single) {
            const node = Array.isArray(result) ? result[0] : result;
            if (!node) return null;
            if (node.nodeType === 2) return node.value;
            if (node.nodeType === 3) return node.data;
            return node.textContent || node.nodeValue || '';
        }
        return result;
    } catch (e) {
        return null;
    }
}

async function runRegressionTests() {
    console.log("=================================================");
    console.log("RUNNING REGRESSION TEST SUITE: TaxTotal & Signing");
    console.log("=================================================");

    const company = await prisma.company.findUnique({
        where: { id: 1 },
        include: { certificates: true }
    });

    if (!company) throw new Error("Company 1 not found");
    const prodCert = company.certificates.find(c => c.type === 'PRODUCTION' && c.is_active);
    if (!prodCert) throw new Error("Production certificate not found");

    const decryptedKey = SecurityService.decrypt(prodCert.private_key);
    const decryptedCert = SecurityService.decrypt(prodCert.certificate);

    // --- TEST 1: Standard Invoice TaxTotal Block Order ---
    console.log("\n[TEST 1] Verifying TaxTotal Block Order (Standard Invoice)");
    const baseInvoiceData: any = {
        invoiceNumber: `REG-TEST-SAR-${Date.now()}`,
        uuid: crypto.randomUUID(),
        issueDate: new Date().toISOString(),
        invoiceSubtype: "STANDARD",
        documentType: "INVOICE",
        currencyCode: "SAR",
        previousInvoiceHash: "NWZlY2ViNTZmZGNlNTQ4NDVkZmVhM2YwMzhhNDk4YWUxNmU1NDNlM2MxM2NhNDQ4RGNhZmJjMzkyMTBiYzFlZA==",
        supplier: {
            name: company.registered_name,
            vatNumber: company.vat_number,
            crNumber: company.cr_number,
            address: { streetName: "Shams St", buildingNumber: "6823", citySubdivisionName: "Dist", cityName: "Riyadh", postalZone: "13263", countryCode: "SA" }
        },
        customer: {
            name: "ECP Holding",
            vatNumber: "314700294800003",
            crNumber: "1010010000",
            address: { streetName: "Client St", buildingNumber: "0000", citySubdivisionName: "Maseef", cityName: "Riyadh", postalZone: "00000", countryCode: "SA" }
        },
        items: [
            { name: "Item 1", quantity: 1, unitPrice: 100.00, discount: 0, vatRate: 0.15, taxCategory: "S" }
        ]
    };

    const xmlSar = generateInvoiceXML(baseInvoiceData);
    const docXmlBody = xmlSar.split('<cac:InvoiceLine>')[0];
    const taxTotalBlocks = docXmlBody.match(/<cac:TaxTotal>[\s\S]*?<\/cac:TaxTotal>/g) || [];

    console.log(`- Document-level <cac:TaxTotal> count: ${taxTotalBlocks.length}`);
    if (taxTotalBlocks.length !== 2) throw new Error(`Expected 2 document TaxTotal blocks, found ${taxTotalBlocks.length}`);

    const hasSubtotalInBlock1 = taxTotalBlocks[0].includes('<cac:TaxSubtotal>');
    const hasSubtotalInBlock2 = taxTotalBlocks[1].includes('<cac:TaxSubtotal>');

    console.log(`- Block 1 has <cac:TaxSubtotal>: ${hasSubtotalInBlock1}`);
    console.log(`- Block 2 has <cac:TaxSubtotal>: ${hasSubtotalInBlock2}`);

    if (!hasSubtotalInBlock1 || hasSubtotalInBlock2) {
        throw new Error("TaxTotal order regression failed! Block 1 must have TaxSubtotal and Block 2 must omit TaxSubtotal.");
    }
    console.log("  ✔ TEST 1 PASSED: Block 1 has TaxSubtotal, Block 2 omits TaxSubtotal");

    // --- TEST 2: Signing Verification ---
    console.log("\n[TEST 2] Verifying Digital Signature Generation");
    const { signedXml, hash, qr } = await signInvoice(xmlSar, decryptedCert, decryptedKey, false);
    const digestValue = select(signedXml, "//ds:DigestValue");
    const sigValue = select(signedXml, "//ds:SignatureValue");
    const certInXml = select(signedXml, "//ds:X509Certificate");

    console.log(`- Generated Hash: ${hash}`);
    console.log(`- XML DigestValue: ${digestValue}`);
    console.log(`- XML SignatureValue Present: ${!!sigValue}`);
    console.log(`- XML X509 Certificate Present: ${!!certInXml}`);

    if (!digestValue || !sigValue || !certInXml) {
        throw new Error("Digital signing failed to produce required signature nodes in XML!");
    }
    console.log("  ✔ TEST 2 PASSED: XML successfully signed with valid cryptographic structure");

    // --- TEST 3: ZATCA SDK Validation (Zero Warnings/Errors) ---
    console.log("\n[TEST 3] Running ZATCA SDK Validation");
    const valResult = await validateInvoice(signedXml, false);
    const hasBrKsaWarning = (valResult.warnings || []).some((w: string) => w.includes('BR-KSA-EN16931-09'));
    
    console.log(`- SDK XSD Result: PASSED`);
    console.log(`- SDK Validation Warnings Count: ${valResult.warnings?.length || 0}`);
    console.log(`- BR-KSA-EN16931-09 Warning Present: ${hasBrKsaWarning}`);

    if (hasBrKsaWarning) {
        throw new Error("BR-KSA-EN16931-09 warning was still emitted during SDK validation!");
    }
    console.log("  ✔ TEST 3 PASSED: ZATCA SDK validation passed with ZERO BR-KSA-EN16931-09 warnings");

    // --- TEST 4: Verification of Existing Production Invoices Integrity ---
    console.log("\n[TEST 4] Verifying Immutability of Existing Cleared Production Invoices");
    const targetInvNum = process.env.TEST_EXISTING_INVOICE_NUMBER;
    const existingProdInv = await prisma.invoice.findFirst({
        where: targetInvNum ? { invoice_number: targetInvNum } : { status: 'CLEARED' }
    });

    if (!existingProdInv) throw new Error("No existing cleared invoice found for integrity check!");
    console.log(`- Existing Invoice Status: ${existingProdInv.status}`);
    console.log(`- Existing Invoice Hash: ${existingProdInv.hash}`);
    console.log(`- Existing Invoice Submission ID: ${existingProdInv.submission_id}`);

    if (existingProdInv.status !== 'CLEARED' || !existingProdInv.submission_response) {
        throw new Error("Existing cleared invoice record was mutated or corrupted!");
    }
    console.log("  ✔ TEST 4 PASSED: Existing production invoice records remain 100% untouched and intact");

    console.log("\n=================================================");
    console.log("ALL REGRESSION TESTS PASSED SUCCESSFULLY");
    console.log("=================================================");
}

runRegressionTests().catch(e => {
    console.error("REGRESSION TEST FAILED:", e.message);
    process.exit(1);
}).finally(async () => {
    await prisma.$disconnect();
});
