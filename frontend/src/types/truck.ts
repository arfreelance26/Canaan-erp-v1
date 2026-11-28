export type NotApplicableMark = { reason: string; by: string; at: string };

export type Truck = {
  id: string;
  truckId: string;
  branchRegisteredTo: string;
  registrationNumber: string;
  manufacturer: string;
  modelName: string;
  truckType: string;
  truckPhotosFileName: string | null;
  chassisNumber: string;
  yearOfManufacture: string;
  tyreLayout: string;
  fuelCapacity: string;
  odometerDuringPurchase: string;
  odometer: string;
  rcValidityDate: string;
  rcExpenses: string;
  rcDocumentUrl: string | null;
  fcExpiryDate: string;
  fcDocumentFileName: string | null;
  fcExpenses: string;
  roadTaxDate: string;
  roadTaxNumber: string;
  roadTaxDocumentFileName: string | null;
  roadTaxExpenses: string;
  insuranceExpiryDate: string;
  insuranceExpenses: string;
  insuranceDocumentProofFileName: string | null;
  nationalPermitNumber: string;
  nationalPermitDate: string;
  nationalPermitProofFileName: string | null;
  nationalPermitExpenses: string;
  localPermitNumber: string;
  localPermitDate: string;
  localPermitProofFileName: string | null;
  localPermitExpenses: string;
  pollutionCertificateDate: string;
  pollutionCertificateNumber: string;
  pollutionCertificateProofFileName: string | null;
  pollutionCertificateExpenses: string;
  /** Vehicle Images — truckPhotosFileName is the Vehicle Identity Image. */
  frontViewFileName: string | null;
  rearViewFileName: string | null;
  leftViewFileName: string | null;
  rightViewFileName: string | null;
  version?: number;
  /** Documents Admin marked Not Applicable (this truck doesn't need them), by
   *  document key ("national_permit"): who, when and why. */
  docsNotApplicable?: Record<string, NotApplicableMark>;
  /** How the truck left the fleet — only on Sold Trucks rows. */
  disposalType?: "Sold" | "Deleted" | null;
  soldDate?: string | null;
  soldOdometer?: number | null;
  soldNote?: string | null;
  soldByName?: string | null;
};
