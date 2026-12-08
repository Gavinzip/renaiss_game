import type { Request, Response } from "express";

export function asyncRoute(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: (error: unknown) => void) => {
    void handler(req, res).catch(next);
  };
}
