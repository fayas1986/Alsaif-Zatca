
import { create } from 'xmlbuilder2';
import { appendFileSync } from 'fs';
import { Invoice } from '../types.js';
import * as crypto from 'crypto';
import { signInvoice as signInvoiceSDK } from './sdkService.js';
import { getKSATimestamp, INITIAL_PIH } from '../utils/api-helpers.js';

const safeNum = (v: any) => Number(v) || 0;

const normalizeTaxCategory = (cat: string | undefined, vatRate: number): string => {
    if (!cat) return vatRate > 0 ? 'S' : 'Z';
    const clean = cat.trim().toUpperCase();
    if (['S', 'Z', 'E', 'O'].includes(clean)) return clean;
    if (clean === 'SRS' || clean === 'STANDARD') return 'S';
    if (clean.includes('EXEMPT') || clean.includes('EXE')) return 'E';
    if (clean.includes('ZERO') || clean === 'Z') return 'Z';
    if (clean === 'OOSP' || clean.includes('OUTSIDE') || clean.includes('OUT OF SCOPE') || clean.includes('OUTOFSCOPE') || clean === 'O') return 'O';
    return vatRate > 0 ? 'S' : 'Z';
};

const normalizeCountryCode = (code: string | undefined): string => {
    if (!code) return 'SA';
    const clean = code.trim().toUpperCase();
    if (clean === 'SAU' || clean === 'KSA' || clean === 'SAUDI ARABIA') return 'SA';
    if (clean === 'ARE' || clean === 'UAE' || clean === 'UNITED ARAB EMIRATES') return 'AE';
    if (clean === 'USA' || clean === 'UNITED STATES') return 'US';
    if (clean === 'GBR' || clean === 'UK' || clean === 'UNITED KINGDOM') return 'GB';
    if (clean === 'BHR' || clean === 'BAHRAIN') return 'BH';
    if (clean === 'KWT' || clean === 'KUWAIT') return 'KW';
    if (clean === 'QAT' || clean === 'QATAR') return 'QA';
    if (clean === 'OMN' || clean === 'OMAN') return 'OM';
    if (clean === 'JOR' || clean === 'JORDAN') return 'JO';
    if (clean === 'EGY' || clean === 'EGYPT') return 'EG';
    return clean.length === 2 ? clean : 'SA';
};

const normalizeBuildingNumber = (num: string | undefined): string => {
    if (!num) return '0000';
    const clean = String(num).replace(/\D/g, '');
    return clean.length === 4 ? clean : '0000';
};

export const generateInvoiceXML = (invoice: Invoice) => {
    // 1. Unified Math (Halala-based to avoid float drift)
    const toHalala = (n: number) => Math.round((n + Number.EPSILON) * 100);
    const fromHalala = (n: number) => (n / 100).toFixed(2);
    
    let totalExclusiveHalala = 0;
    let totalVatHalala = 0;
    const taxSubtotals: Record<string, { taxableHalala: number, taxHalala: number, rate: number, category: string, exemptionCode?: string, exemptionReason?: string }> = {};

    let totalAllowanceHalala = 0;
    let totalChargeHalala = 0;

    const items = (Array.isArray(invoice.items) ? invoice.items : []).map((it, idx) => {
        const qty = safeNum(it.quantity);
        const price = safeNum(it.unitPrice);
        const discount = safeNum(it.discount);
        const rawRateInput = it.vatRate !== undefined && it.vatRate !== null
            ? Number(it.vatRate)
            : (it.taxRate !== undefined && it.taxRate !== null ? Number(it.taxRate) : undefined);
        const category = normalizeTaxCategory(it.taxCategory || it.taxCategoryCode, rawRateInput ?? 0.15);
        const rawRate = (category === 'Z' || category === 'E' || category === 'O')
            ? 0
            : (rawRateInput !== undefined && !isNaN(rawRateInput) ? rawRateInput : 0.15);
        const ratePercent = rawRate > 0 && rawRate < 1 ? rawRate * 100 : rawRate;

        const grossHalala = toHalala(qty * price);
        const discountHalala = toHalala(discount);
        const lineNetHalala = grossHalala - discountHalala;
        const lineVatHalala = Math.round((lineNetHalala * ratePercent) / 100);

        totalExclusiveHalala += lineNetHalala;
        totalVatHalala += lineVatHalala;
        totalAllowanceHalala += discountHalala;

        // Group for TaxSubtotal
        const key = `${category}_${ratePercent.toFixed(2)}`;
        if (!taxSubtotals[key]) {
            taxSubtotals[key] = {
                taxableHalala: 0,
                taxHalala: 0,
                rate: ratePercent,
                category,
                exemptionCode: (it as any).taxExemptionReasonCode,
                exemptionReason: (it as any).taxExemptionReason
            };
        }
        taxSubtotals[key].taxableHalala += lineNetHalala;
        taxSubtotals[key].taxHalala += lineVatHalala;

        const lineInclusiveHalala = lineNetHalala + lineVatHalala;

        return {
            ...it,
            lineNetStr: fromHalala(lineNetHalala),
            lineVatStr: fromHalala(lineVatHalala),
            lineInclusiveStr: fromHalala(lineInclusiveHalala),
            ratePercentStr: ratePercent.toFixed(2),
            category,
            qtyStr: qty.toString(),
            priceStr: price.toFixed(2)
        };
    });

    const totalInclusiveHalala = totalExclusiveHalala + totalVatHalala;

    const ksaTimestamp = getKSATimestamp(invoice.issueDate ? new Date(invoice.issueDate) : undefined);
    const [datePart, timeWithOffset] = ksaTimestamp.split('T');
    const timePart = timeWithOffset.split('+')[0].split('.')[0]; // HH:mm:ss

    try {
        const isStandard = String(invoice.invoiceSubtype || '').toUpperCase() === 'STANDARD';
        const typeCode = invoice.documentType === 'CREDIT_NOTE' ? '381' : (invoice.documentType === 'DEBIT_NOTE' ? '383' : '388');
        const explicitSubtypeCode = (invoice as any).invoiceTypeCode;
        const subtypeCode = (typeof explicitSubtypeCode === 'string' && explicitSubtypeCode.length === 7)
            ? explicitSubtypeCode
            : (isStandard ? '0100000' : '0200000');
        const isExport = Boolean((invoice as any).isExport) || (subtypeCode.length >= 5 && subtypeCode[4] === '1');

        const xml = create({ version: '1.0', encoding: 'UTF-8' })
            .ele('Invoice', {
                'xmlns': 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2',
                'xmlns:cac': 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2',
                'xmlns:cbc': 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2',
                'xmlns:ext': 'urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2',
                'xmlns:sig': 'urn:oasis:names:specification:ubl:schema:xsd:CommonSignatureComponents-2',
                'xmlns:sac': 'urn:oasis:names:specification:ubl:schema:xsd:SignatureAggregateComponents-2',
                'xmlns:sbc': 'urn:oasis:names:specification:ubl:schema:xsd:SignatureBasicComponents-2',
                'xmlns:ds': 'http://www.w3.org/2000/09/xmldsig#'
            })
            .ele('cbc:ProfileID').txt((invoice as any).profileId || 'reporting:1.0').up()
            .ele('cbc:ID').txt(invoice.invoiceNumber).up()
            .ele('cbc:UUID').txt(invoice.uuid || crypto.randomUUID()).up()
            .ele('cbc:IssueDate').txt(datePart).up()
            .ele('cbc:IssueTime').txt(timePart).up()
            .ele('cbc:InvoiceTypeCode', { name: subtypeCode }).txt(typeCode).up()
            .ele('cbc:Note').txt(invoice.instructionNote || 'This is a computer generated invoice').up()
            .ele('cbc:DocumentCurrencyCode').txt(invoice.currencyCode || 'SAR').up()
            .ele('cbc:TaxCurrencyCode').txt('SAR').up();

        // Billing Reference (Mandatory for Credit/Debit Notes — MUST precede AdditionalDocumentReference in UBL 2.1 XSD)
        if (invoice.billingReference) {
            const br = invoice.billingReference;
            const brId = typeof br === 'string' ? br : br.id;
            const brNode = xml.ele('cac:BillingReference')
                .ele('cac:InvoiceDocumentReference');
            
            brNode.ele('cbc:ID').txt(brId).up();
            
            if (typeof br !== 'string' && br.issueDate) {
                brNode.ele('cbc:IssueDate').txt(br.issueDate).up();
            }
            if (typeof br !== 'string' && br.uuid) {
                brNode.ele('cbc:UUID').txt(br.uuid).up();
            }
            brNode.up().up();
        }

        // Previous Invoice Hash (PIH)
        xml.ele('cac:AdditionalDocumentReference')
            .ele('cbc:ID').txt('PIH').up()
            .ele('cac:Attachment')
            .ele('cbc:EmbeddedDocumentBinaryObject', { mimeCode: 'text/plain' })
            .txt(invoice.previousInvoiceHash || INITIAL_PIH)
            .up()
            .up()
            .up();
            
        // Invoice Counter Value (ICV)
        xml.ele('cac:AdditionalDocumentReference')
            .ele('cbc:ID').txt('ICV').up()
            .ele('cbc:UUID').txt(String((invoice as any).invoiceCounterValue || '1')).up()
            .up();

        // Supplier
        xml.ele('cac:AccountingSupplierParty')
            .ele('cac:Party')
            .ele('cac:PartyIdentification')
            .ele('cbc:ID', { schemeID: 'CRN' }).txt(invoice.supplier?.crNumber || '1010010000').up()
            .up()
            .ele('cac:PostalAddress')
            .ele('cbc:StreetName').txt(invoice.supplier?.address?.streetName || 'Unknown').up()
            .ele('cbc:BuildingNumber').txt(invoice.supplier?.address?.buildingNumber || '0000').up()
            .ele('cbc:CitySubdivisionName').txt(invoice.supplier?.address?.citySubdivisionName || invoice.supplier?.address?.cityName || 'Riyadh').up()
            .ele('cbc:CityName').txt(invoice.supplier?.address?.cityName || 'Riyadh').up()
            .ele('cbc:PostalZone').txt(invoice.supplier?.address?.postalZone || '12345').up()
            .ele('cac:Country')
            .ele('cbc:IdentificationCode').txt('SA').up()
            .up()
            .up()
            .ele('cac:PartyTaxScheme')
            .ele('cbc:CompanyID').txt(invoice.supplier?.vatNumber || '300000000000003').up()
            .ele('cac:TaxScheme')
            .ele('cbc:ID').txt('VAT').up()
            .up()
            .up()
            .ele('cac:PartyLegalEntity')
            .ele('cbc:RegistrationName').txt(invoice.supplier?.name || 'Default Supplier Organization').up()
            .up()
            .up()
            .up();

        // Customer
        const custParty = xml.ele('cac:AccountingCustomerParty').ele('cac:Party');
        
        // 1. PartyIdentification for Standard Invoices (Mandatory for BR-KSA-14 & BR-KSA-81)
        if (isStandard) {
            const rawCrn = invoice.customer?.crNumber || (invoice.customer as any)?.cr_number || (invoice.customer as any)?.account || '1010010000';
            const cleanCrn = String(rawCrn).replace(/[^a-zA-Z0-9]/g, '') || '1010010000';
            const schemeId = (invoice.customer as any)?.schemeId || (isExport ? 'OTH' : 'CRN');
            
            custParty.ele('cac:PartyIdentification')
                .ele('cbc:ID', { schemeID: schemeId }).txt(cleanCrn).up()
                .up();
        }

        // 2. Postal Address
        const buyerCountryCode = normalizeCountryCode(invoice.customer?.address?.countryCode);
        const custPostal = custParty.ele('cac:PostalAddress')
            .ele('cbc:StreetName').txt(invoice.customer?.address?.streetName || 'Unknown').up();
        if (!isExport || buyerCountryCode === 'SA') {
            custPostal.ele('cbc:BuildingNumber').txt(normalizeBuildingNumber(invoice.customer?.address?.buildingNumber)).up();
            custPostal.ele('cbc:CitySubdivisionName').txt(invoice.customer?.address?.citySubdivisionName || invoice.customer?.address?.cityName || 'Riyadh').up();
        }
        custPostal
            .ele('cbc:CityName').txt(invoice.customer?.address?.cityName || (isExport ? 'Manama' : 'Riyadh')).up()
            .ele('cbc:PostalZone').txt(invoice.customer?.address?.postalZone || '12345').up()
            .ele('cac:Country')
            .ele('cbc:IdentificationCode').txt(buyerCountryCode).up()
            .up()
            .up();

        // 3. PartyTaxScheme (Ensure 15 digits starting/ending with 3 for BR-KSA-44; MUST be omitted for Export invoices per BR-KSA-46)
        const rawBuyerVat = invoice.customer?.vatNumber || (invoice.customer as any)?.vat_number || '';
        const cleanBuyerVat = String(rawBuyerVat).replace(/\D/g, '');
        const isValidBuyerVat = cleanBuyerVat.length === 15 && cleanBuyerVat.startsWith('3') && cleanBuyerVat.endsWith('3');

        if (!isExport) {
            if (isValidBuyerVat) {
                custParty.ele('cac:PartyTaxScheme')
                    .ele('cbc:CompanyID').txt(cleanBuyerVat).up()
                    .ele('cac:TaxScheme')
                    .ele('cbc:ID').txt('VAT').up()
                    .up()
                    .up();
            } else if (isStandard) {
                custParty.ele('cac:PartyTaxScheme')
                    .ele('cbc:CompanyID').txt('300000000000003').up()
                    .ele('cac:TaxScheme')
                    .ele('cbc:ID').txt('VAT').up()
                    .up()
                    .up();
            }
        }

        // 4. PartyLegalEntity
        custParty.ele('cac:PartyLegalEntity')
            .ele('cbc:RegistrationName').txt(invoice.customer?.name || 'Customer').up()
            .up()
            .up()
            .up();

        // Delivery / Supply Date (Mandatory for Standard Tax Invoices to satisfy BR-KSA-15)
        const rawSupplyDate = String((invoice as any).supplyDate || (invoice as any).deliveryDate || invoice.issueDate || datePart).split('T')[0].split(' ')[0];
        let supplyDateStr = rawSupplyDate;
        const ddmmyyyy = rawSupplyDate.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
        if (ddmmyyyy) {
            supplyDateStr = `${ddmmyyyy[3]}-${ddmmyyyy[2].padStart(2, '0')}-${ddmmyyyy[1].padStart(2, '0')}`;
        }
        xml.ele('cac:Delivery')
            .ele('cbc:ActualDeliveryDate').txt(supplyDateStr).up()
            .up();

        // PaymentMeans (Mandatory for Credit/Debit Notes to satisfy BR-KSA-17)
        if (typeCode === '381' || typeCode === '383') {
            xml.ele('cac:PaymentMeans')
               .ele('cbc:PaymentMeansCode').txt('10').up()
               .ele('cbc:InstructionNote').txt(invoice.instructionNote || 'Cancellation or adjustment of transport services').up()
               .up();
        }

        // Tax Total Section
        const docCurrency = invoice.currencyCode || 'SAR';
        const taxCurrency = 'SAR';

        // 1. First TaxTotal (Tax Amount with Subtotals in Document Currency - required by ZATCA rule BR-KSA-EN16931-09)
        const taxTotalNode = xml.ele('cac:TaxTotal');
        taxTotalNode.ele('cbc:TaxAmount', { currencyID: docCurrency }).txt(fromHalala(totalVatHalala)).up();
        
        Object.values(taxSubtotals).forEach(sub => {
            const catNode = taxTotalNode.ele('cac:TaxSubtotal')
                .ele('cbc:TaxableAmount', { currencyID: docCurrency }).txt(fromHalala(sub.taxableHalala)).up()
                .ele('cbc:TaxAmount', { currencyID: docCurrency }).txt(fromHalala(sub.taxHalala)).up()
                .ele('cac:TaxCategory')
                    .ele('cbc:ID').txt(sub.category).up()
                    .ele('cbc:Percent').txt(sub.rate.toFixed(2)).up();

            // Mandatory ZATCA Exemption Reason Code & Text for Z, E, O categories (BR-KSA-69 / BR-KSA-83)
            if (sub.category === 'Z') {
                catNode.ele('cbc:TaxExemptionReasonCode').txt(sub.exemptionCode || 'VATEX-SA-32').up();
                catNode.ele('cbc:TaxExemptionReason').txt(sub.exemptionReason || 'Export of goods').up();
            } else if (sub.category === 'E') {
                catNode.ele('cbc:TaxExemptionReasonCode').txt(sub.exemptionCode || 'VATEX-SA-29').up();
                catNode.ele('cbc:TaxExemptionReason').txt(sub.exemptionReason || 'Financial services mentioned in Article 29 of the VAT Regulations').up();
            } else if (sub.category === 'O') {
                catNode.ele('cbc:TaxExemptionReasonCode').txt(sub.exemptionCode || 'VATEX-SA-OOS').up();
                catNode.ele('cbc:TaxExemptionReason').txt(sub.exemptionReason || 'Not subject to VAT').up();
            }

            catNode
                    .ele('cac:TaxScheme')
                        .ele('cbc:ID').txt('VAT').up()
                    .up()
                .up()
            .up();
        });
        taxTotalNode.up();

        // 2. Second TaxTotal (Overall Accounting Tax Amount in SAR without subtotals - required when TaxCurrencyCode is present)
        xml.ele('cac:TaxTotal')
           .ele('cbc:TaxAmount', { currencyID: taxCurrency }).txt(fromHalala(totalVatHalala)).up()
           .up();

        // Legal Monetary Totals (ZATCA Full Breakdown Requirement)
        xml.ele('cac:LegalMonetaryTotal')
            .ele('cbc:LineExtensionAmount', { currencyID: 'SAR' }).txt(fromHalala(totalExclusiveHalala)).up()
            .ele('cbc:TaxExclusiveAmount', { currencyID: 'SAR' }).txt(fromHalala(totalExclusiveHalala)).up()
            .ele('cbc:TaxInclusiveAmount', { currencyID: 'SAR' }).txt(fromHalala(totalInclusiveHalala)).up()
            .ele('cbc:AllowanceTotalAmount', { currencyID: 'SAR' }).txt(fromHalala(totalAllowanceHalala)).up()
            .ele('cbc:ChargeTotalAmount', { currencyID: 'SAR' }).txt(fromHalala(totalChargeHalala)).up()
            .ele('cbc:PayableAmount', { currencyID: 'SAR' }).txt(fromHalala(totalInclusiveHalala)).up()
            .up();


        // Map items...
        items.forEach((item, index) => {
            const xmlLine = xml.ele('cac:InvoiceLine')
                .ele('cbc:ID').txt((index + 1).toString()).up()
                .ele('cbc:InvoicedQuantity', { unitCode: 'PCE' }).txt(item.qtyStr).up()
                .ele('cbc:LineExtensionAmount', { currencyID: 'SAR' }).txt(item.lineNetStr).up();

            // Line-Level Discount (AllowanceCharge) - Mandatory for explicit discounts
            const discountAmount = safeNum(item.discount);
            if (discountAmount > 0) {
                xmlLine.ele('cac:AllowanceCharge')
                    .ele('cbc:ChargeIndicator').txt('false').up()
                    .ele('cbc:AllowanceChargeReason').txt('discount').up()
                    .ele('cbc:Amount', { currencyID: 'SAR' }).txt(fromHalala(toHalala(discountAmount))).up()
                .up();
            }
                
            // Line-level TaxTotal: contains TaxAmount and RoundingAmount (KSA-12 Line Amount with VAT)
            xmlLine.ele('cac:TaxTotal')
                    .ele('cbc:TaxAmount', { currencyID: 'SAR' }).txt(item.lineVatStr).up()
                    .ele('cbc:RoundingAmount', { currencyID: 'SAR' }).txt(item.lineInclusiveStr).up()
                .up() // Close TaxTotal

                .ele('cac:Item')
                    .ele('cbc:Name').txt(item.name || 'Item').up()
                    .ele('cac:ClassifiedTaxCategory')
                        .ele('cbc:ID').txt(item.category).up()
                        .ele('cbc:Percent').txt(item.ratePercentStr).up()
                        .ele('cac:TaxScheme')
                            .ele('cbc:ID').txt('VAT').up()
                        .up() // Close TaxScheme
                    .up() // Close ClassifiedTaxCategory
                .up() // Close Item
                
                .ele('cac:Price')
                    .ele('cbc:PriceAmount', { currencyID: 'SAR' }).txt(safeNum(item.unitPrice).toFixed(4)).up()
                .up() // Close Price
            .up(); // Close InvoiceLine
        });

        return xml.end({ prettyPrint: true });
    } catch (err: any) {
        throw new Error(err?.message || 'Unknown XML generation error');
    }
};

export const computeXMLHash = (xmlContent: string) => {
    // Canonicalize XML if possible, but for ZATCA simplified hash is usually SHA256 of the content
    // Note: To match SDK, we usually need canonicalization (C14N). 
    // Since we don't have a robust C14N lib in JS easily, we rely on the SDK for the final hash.
    // This function is kept for basic pre-checks or non-signed hashing.
    return crypto.createHash('sha256').update(xmlContent).digest('base64');
};

export const signInvoiceXML = async (xmlContent: string, certificate: string, privateKey: string) => {
    try {
        console.log("Signing Invoice via SDK...");
        const result = await signInvoiceSDK(xmlContent, certificate, privateKey);
        return {
            signedXml: result.signedXml,
            invoiceHash: result.hash,
            qr: result.qr
        };
    } catch (error) {
        console.error("SDK Signing failed", error);
        throw error;
    }
}

export const createInvoiceXml = generateInvoiceXML;
