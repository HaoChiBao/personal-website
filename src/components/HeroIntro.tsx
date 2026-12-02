import type { EducationEntry, Profile } from "@/content";

/**
 * Pulls a short graduation snippet out of a free-form date range, e.g.
 * "September 2022 – Expected April 2027" -> "Expected 2027".
 */
function graduationLabel(dates: string): string {
  const years = dates.match(/\d{4}/g);
  const year = years?.[years.length - 1];
  if (!year) return dates;
  return /expected/i.test(dates) ? `Expected ${year}` : year;
}

function educationLine(entry: EducationEntry): string {
  const grad = graduationLabel(entry.dates);
  return ["B.Sc. Computer Science", entry.school, grad].filter(Boolean).join(" · ");
}

type Props = {
  profile: Profile;
  education?: EducationEntry;
};

export default function HeroIntro({ profile, education }: Props) {
  return (
    <div className="hero__intro">
      <p className="hero__headline">{profile.headline}</p>
      <p className="hero__bio">{profile.bio}</p>
      {education ? (
        <p className="hero__edu">{educationLine(education)}</p>
      ) : null}
    </div>
  );
}
